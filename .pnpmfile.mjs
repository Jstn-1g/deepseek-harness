/**
 * Keep repository-only source navigation out of published Harness manifests.
 *
 * Workspace packages expose `./src/*` so tests and development tools can
 * address unbundled modules through their package links. Harness tarballs do
 * not publish `src`, so retaining that export would point consumers at files
 * that are absent from the package. Vendored packages are excluded because
 * their release family deliberately publishes its source tree.
 *
 * @param {Record<string, unknown>} pkg - Manifest pnpm is about to pack.
 * @returns {Record<string, unknown>} The manifest written into the tarball.
 */
function beforePacking(pkg) {
  const isHarnessPackage = pkg.name === '@deepseek-ai/dsh'
    || (typeof pkg.name === 'string' && pkg.name.startsWith('@deepseek-ai/dsh-'))
  if (!isHarnessPackage) return pkg
  if (pkg.exports === null || typeof pkg.exports !== 'object' || Array.isArray(pkg.exports)) return pkg
  if (pkg.exports['./src/*'] !== './src/*') return pkg

  const exportsField = { ...pkg.exports }
  delete exportsField['./src/*']
  return { ...pkg, exports: exportsField }
}

export const hooks = { beforePacking }
