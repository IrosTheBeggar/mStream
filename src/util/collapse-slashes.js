// Where a request whose path has extra slashes at either end is sent: the
// same path without them. The webapp's relative URLs need a path that ends in
// one slash, and the routes and folders are matched against a path that
// begins with one.
//
//   collapseOuterSlashes('/admin//')   -> '/admin/'
//   collapseOuterSlashes('/a//b///')   -> '/a//b/'
//   collapseOuterSlashes('//admin//')  -> '/admin/'
//   collapseOuterSlashes('//admin')    -> '/admin'
//   collapseOuterSlashes('//')         -> '/'
//
// The result is always a path on this server: it begins with exactly one
// slash. So the run of slashes a path begins with is cut to one, like the run
// it ends in, and a backslash, a tab or a line break in that first run goes
// with it: the URL standard, which a browser follows, reads a backslash as a
// slash and leaves tabs and line breaks out. What lies between the two ends
// is not touched, and nothing is decoded.
//
// Each end is found by walking the string, not with a regular expression:
// one pass, however long the path is.
const STARTS_A_PATH = new Set(['/', '\\', '\t', '\n', '\r']);

export function collapseOuterSlashes(path) {
  let start = 0;
  while (start < path.length && STARTS_A_PATH.has(path[start])) { start++; }
  let end = path.length;
  while (end > start && path[end - 1] === '/') { end--; }
  if (start === end) { return '/'; }
  return `/${path.slice(start, end)}${end < path.length ? '/' : ''}`;
}

// Whether a path has extra slashes for collapseOuterSlashes() to cut: it ends
// in more than one slash, or begins with more than one of the characters
// above. The result of collapseOuterSlashes() never has any.
export function hasExtraOuterSlashes(path) {
  return path.endsWith('//') || (STARTS_A_PATH.has(path[0]) && STARTS_A_PATH.has(path[1]));
}
