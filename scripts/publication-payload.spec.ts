import { describe, expect, it } from 'vitest'
import {
  hasTypertRemoteNavigation,
  isForbiddenPublicationFile,
  validatePublishedExportTargets,
  validateTarballPayload,
} from './publication-payload.ts'

function validateFixtureTarball(files: readonly string[]): () => void {
  return () => {
    validateTarballPayload(files, 'fixture.tgz')
  }
}

describe('publication payload policy', () => {
  it.each([
    'lib/index.js',
    'lib/types/index.d.ts',
    'lib/styles/base.css',
  ])('accepts %s', (file) => {
    expect(isForbiddenPublicationFile(file)).toBe(false)
  })

  it.each([
    'src',
    './src',
    'src/',
    'src/index.ts',
    './src/index.ts',
    String.raw`src\index.ts`,
    'lib/types/index.d.ts.map',
    './lib/types/index.d.ts.map',
    'lib/typert.remote-client.d.ts.map',
    'lib/client.js.map',
    './lib/client.js.map',
  ])('rejects static manifest path %s', (file) => {
    expect(isForbiddenPublicationFile(file)).toBe(true)
  })

  it('rejects source members in packed tarballs', () => {
    expect(validateFixtureTarball([
      'package/package.json',
      'package/src/index.ts',
    ])).toThrow('fixture.tgz publishes source file package/src/index.ts')
  })

  it('rejects source maps in packed tarballs', () => {
    expect(validateFixtureTarball([
      'package/package.json',
      'package/lib/types/index.d.ts.map',
    ])).toThrow('fixture.tgz publishes source map package/lib/types/index.d.ts.map')
    expect(validateFixtureTarball([
      'package/package.json',
      'package/lib/typert.remote-client.d.ts.map',
    ])).toThrow('fixture.tgz publishes source map package/lib/typert.remote-client.d.ts.map')
    expect(validateFixtureTarball([
      'package/package.json',
      'package/lib/client.js.map',
    ])).toThrow('fixture.tgz publishes source map package/lib/client.js.map')
  })

  it('accepts a clean packed tarball', () => {
    expect(validateFixtureTarball([
      'package/package.json',
      'package/lib/index.js',
      'package/lib/types/index.d.ts',
      'package/lib/styles/base.css',
    ])).not.toThrow()
  })

  it('rejects packed exports that point at omitted source or map files', () => {
    expect(() => {
      validatePublishedExportTargets({ exports: { './src/*': './src/*' } }, 'fixture.tgz')
    }).toThrow('fixture.tgz exports forbidden publication path ./src/*')
    expect(() => {
      validatePublishedExportTargets({ exports: { './debug-map': { default: './lib/index.js.map' } } }, 'fixture.tgz')
    }).toThrow('fixture.tgz exports forbidden publication path ./lib/index.js.map')
  })

  it('accepts nested runtime and type exports from the packed payload', () => {
    expect(() => {
      validatePublishedExportTargets({
        exports: {
          '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
          './package.json': './package.json',
        },
      }, 'fixture.tgz')
    }).not.toThrow()
  })

  it('recognizes only the canonical Host-for-Client export pair', () => {
    expect(hasTypertRemoteNavigation({
      exports: {
        './remote': {
          types: './lib/typert.remote-client.d.ts',
          default: './lib/typert.remote-client.js',
        },
      },
    })).toBe(true)
    expect(hasTypertRemoteNavigation({ exports: { './remote': './lib/remote.js' } })).toBe(false)
  })
})
