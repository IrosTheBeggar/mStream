// Whether a request path is written plainly: read the same way by the
// router, which matches a route against the path as it was written, and by a
// static folder, which decodes the path and resolves it before it looks for a
// file.
//
//   isPlainPath('/admin/index.js')           -> true
//   isPlainPath('/assets/img/logo_@2X.png')  -> true
//   isPlainPath('/admin%2Findex.js')         -> false
//   isPlainPath('/a/../b')                   -> false
//
// A plain path is steps with one slash between them, and at most one slash at
// the end. A step is made of letters, digits and "-", "_", ".", "@", and
// neither begins nor ends with a dot. So there is nothing to decode (no "%"),
// nothing to resolve (no empty step, no "." or ".."), and no name that a file
// system may take for another one: no backslash, colon, tilde or space, and
// nothing outside ASCII. The file a static folder reads for such a path is
// the folder plus the path's own steps, on every platform.
//
// Used where a route must stand for a folder: see the webapp's folder in
// server.js. Every file of the webapp has a plain path
// (test/unit/plain-path.test.mjs); a new sign in a file name there needs a
// reason to be added here.
const PLAIN_STEP = /^[A-Za-z0-9_@-](?:[A-Za-z0-9._@-]*[A-Za-z0-9_@-])?$/;

export function isPlainPath(path) {
  if (path[0] !== '/') { return false; }
  const steps = path.slice(1).split('/');
  // one slash at the end, and the root itself
  if (steps[steps.length - 1] === '') { steps.pop(); }
  return steps.every((step) => PLAIN_STEP.test(step));
}
