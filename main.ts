// Fastest nested JSON flattener to dotted CSV.
//
// Reads the single <input>/<id>.in file (a JSON array of row objects),
// flattens nested plain objects into dotted columns (a.b.c), keeps arrays as
// compact JSON cells, and writes <output>/<id>.out as CSV with LF endings.
//
// Design: one JSON.parse, one recursive walk over a path trie (each trie node
// caches its dotted name and column index, so names are built once), cells in
// flat parallel arrays, then rows emitted either through a dense reusable
// line array (few columns / dense rows) or as comma-runs over packed-sorted
// cells (many columns / sparse rows), whichever the data shape favors.
// CommonJS require on purpose: with no package.json beside main.ts, an ESM
// import makes Node parse the file as CJS first, fail, and reparse as ESM.
const { readdirSync, readFileSync, writeFileSync } = require('node:fs');

const dirIn = process.env.MAKEFUN_INPUT_DIR || '/input';
const dirOut = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const file = readdirSync(dirIn).find((f) => f.endsWith('.in'));
const data = JSON.parse(readFileSync(dirIn + '/' + file).toString('utf8'));

const NEEDS_QUOTE = /[",\n\r]/;
// Quote a field only when it contains a comma, quote, LF or CR; double quotes.
function esc(s) {
  return NEEDS_QUOTE.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}
// JSON.stringify output never contains a literal LF/CR (control chars are
// escaped), so array cells only need the comma/quote checks.
function escArr(s) {
  return s.indexOf(',') >= 0 || s.indexOf('"') >= 0 ? '"' + s.replaceAll('"', '""') + '"' : s;
}

// Column registry keyed by full dotted name. Null-prototype so keys such as
// "__proto__" or "constructor" are ordinary entries, and a dotted key
// ({"a.b":1}) shares its column with the nested path ({"a":{"b":2}}).
const colIndex = Object.create(null);
const colNames = [];
// Cells in flat parallel arrays with per-row start offsets. Null and empty
// string cells are not stored: they render empty, same as a missing field,
// but their column is still registered above.
const cellCol = [];
const cellVal = [];
const rowStart = [0];
// Path trie node: children dict, full dotted name, column index (-1 = the
// node has not been seen as a leaf yet).
const root = { c: Object.create(null), name: '', idx: -1 };

function walk(obj, node) {
  for (const k in obj) {
    const v = obj[k];
    let child = node.c[k];
    if (child === undefined) {
      child = { c: Object.create(null), name: node.name ? node.name + '.' + k : k, idx: -1 };
      node.c[k] = child;
    }
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      walk(v, child);
      continue;
    }
    let idx = child.idx;
    if (idx < 0) {
      idx = colIndex[child.name];
      if (idx === undefined) {
        idx = colNames.length;
        colIndex[child.name] = idx;
        colNames.push(child.name);
      }
      child.idx = idx;
    }
    if (v === null || v === '') continue;
    cellCol.push(idx);
    cellVal.push(
      typeof v === 'string' ? esc(v) : typeof v === 'object' ? escArr(JSON.stringify(v)) : String(v),
    );
  }
}
for (let i = 0; i < data.length; i++) {
  walk(data[i], root);
  rowStart.push(cellCol.length);
}

// Sort columns by full dotted name (default JS string order = UTF-16 code
// units) and remap discovery index -> sorted position.
const ncols = colNames.length;
const pos = new Int32Array(ncols);
const header = new Array(ncols);
const order = colNames.map((_, i) => i).sort((a, b) => (colNames[a] < colNames[b] ? -1 : 1));
for (let i = 0; i < ncols; i++) {
  pos[order[i]] = i;
  header[i] = esc(colNames[order[i]]);
}

const out = [header.join(',')];
const avgCells = data.length ? cellCol.length / data.length : 0;
// Measured crossover: comma-runs win once columns outnumber the average
// stored cells per row by roughly 30x (e.g. ~900 columns / ~9 cells).
if (ncols > 28 * avgCells && ncols > 32) {
  // Sparse rows over many columns: sort each row's cells by sorted position
  // (packed into one Float64 per cell: position * 2^32 + cell index) and emit
  // comma-runs for the empty stretches instead of joining a wide line array.
  const packed = new Float64Array(cellCol.length);
  for (let c = 0; c < cellCol.length; c++) packed[c] = pos[cellCol[c]] * 4294967296 + c;
  const emptyRow = ncols > 0 ? ','.repeat(ncols - 1) : '';
  for (let r = 0; r < data.length; r++) {
    const s = rowStart[r];
    const e = rowStart[r + 1];
    if (e === s) {
      out.push(emptyRow);
      continue;
    }
    const seg = packed.subarray(s, e).sort();
    let str = '';
    let next = 0; // fields already emitted in this row
    for (let i = 0; i < seg.length; i++) {
      const p = Math.floor(seg[i] / 4294967296);
      str += ','.repeat(p - next + (next > 0 ? 1 : 0)) + cellVal[seg[i] - p * 4294967296];
      next = p + 1;
    }
    if (next < ncols) str += ','.repeat(ncols - next);
    out.push(str);
  }
} else {
  // Dense rows / few columns: fill a reusable line array and join it.
  const line = new Array(ncols).fill('');
  const touched = [];
  for (let r = 0; r < data.length; r++) {
    touched.length = 0;
    for (let c = rowStart[r]; c < rowStart[r + 1]; c++) {
      const p = pos[cellCol[c]];
      line[p] = cellVal[c];
      touched.push(p);
    }
    out.push(line.join(','));
    for (let i = 0; i < touched.length; i++) line[touched[i]] = '';
  }
}
writeFileSync(dirOut + '/' + file.slice(0, -3) + '.out', out.join('\n') + '\n');
