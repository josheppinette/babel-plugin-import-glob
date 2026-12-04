'use strict'

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const glob = require('glob')
const capture = require('minimatch-capture')

const QUERY_KEYS = new Set(['lazy', 'pick', 'chunk'])

// parseSource splits off a query only when every key in it is an option.
function parseSource(source) {
  const index = source.lastIndexOf('?')
  const params = new URLSearchParams(index === -1 ? '' : source.slice(index))
  const keys = [...params.keys()]
  if (!keys.length || !keys.every((key) => QUERY_KEYS.has(key))) {
    return { pattern: source, lazy: false, pick: [], chunk: null }
  }
  return {
    pattern: source.slice(0, index),
    lazy: params.has('lazy'),
    pick: (params.get('pick') ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean),
    chunk: params.get('chunk')
  }
}

function globBase(cwd, pattern) {
  let dir = pattern
  while (glob.hasMagic(dir)) {
    dir = path.dirname(dir)
  }
  return path.resolve(cwd, dir)
}

function find(cwd, pattern) {
  const files = glob.sync(pattern, { cwd, absolute: true }).sort()
  const absolute = path.resolve(cwd, pattern)
  return capture.match(files, absolute).map(([filepath, name]) => {
    return {
      absolute: filepath,
      filepath: './' + path.relative(cwd, filepath),
      name,
      id: '_' + crypto.randomBytes(16).toString('hex')
    }
  })
}

function parserPlugins(filepath) {
  const ext = path.extname(filepath)
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return ['typescript']
  if (ext === '.tsx') return ['typescript', 'jsx']
  return ['jsx']
}

// unwrap strips the TypeScript wrappers evaluate() cannot see through.
function unwrap(expression) {
  while (
    expression.isTSAsExpression() ||
    expression.isTSSatisfiesExpression() ||
    expression.isTSTypeAssertion() ||
    expression.isTSNonNullExpression() ||
    expression.isParenthesizedExpression()
  ) {
    expression = expression.get('expression')
  }
  return expression
}

// pickExports evaluates a module's named const exports, skipping missing ones.
function pickExports(core, filepath, names) {
  const code = fs.readFileSync(filepath, 'utf8')
  const ast = core.parseSync(code, {
    filename: filepath,
    babelrc: false,
    configFile: false,
    sourceType: 'module',
    parserOpts: { plugins: parserPlugins(filepath) }
  })

  const fail = (name, node, reason) => {
    const line = node?.loc ? `:${node.loc.start.line}` : ''
    return new Error(
      `Cannot pick '${name}' from ${filepath}${line}: ${reason}.`
    )
  }

  const values = {}

  core.traverse(ast, {
    Program(program) {
      // exported maps each export name to its local name and error node.
      const exported = new Map()
      for (const statement of program.get('body')) {
        if (!statement.isExportNamedDeclaration() || statement.node.source) {
          continue
        }
        const declaration = statement.get('declaration')
        if (declaration.isVariableDeclaration()) {
          for (const declarator of declaration.get('declarations')) {
            for (const local of Object.keys(
              declarator.getBindingIdentifiers()
            )) {
              exported.set(local, { local, node: declarator.node })
            }
          }
        } else if (
          (declaration.isFunctionDeclaration() ||
            declaration.isClassDeclaration()) &&
          declaration.node.id
        ) {
          const local = declaration.node.id.name
          exported.set(local, { local, node: declaration.node })
        }
        for (const specifier of statement.node.specifiers) {
          if (specifier.type !== 'ExportSpecifier') continue
          const name = specifier.exported.name ?? specifier.exported.value
          exported.set(name, { local: specifier.local.name, node: specifier })
        }
      }

      for (const name of names) {
        const entry = exported.get(name)
        if (!entry) continue

        // declarator is set only for a plain, non-destructured const.
        const binding = entry.local && program.scope.getBinding(entry.local)
        const declarator =
          binding?.kind === 'const' &&
          binding.path.isVariableDeclarator() &&
          binding.path.get('id').isIdentifier() &&
          binding.path
        const init = declarator && declarator.get('init')
        if (!init?.node) {
          throw fail(
            name,
            binding?.path.node ?? entry.node,
            'must be a const with a value'
          )
        }
        const result = unwrap(init).evaluate()
        if (!result.confident) {
          throw fail(
            name,
            result.deopt?.node ?? init.node,
            'value is not statically evaluable'
          )
        }
        values[name] = result.value
      }

      program.stop()
    }
  })

  return values
}

function makeImport(t, localName, src) {
  return t.importDeclaration(
    [t.importDefaultSpecifier(t.identifier(localName))],
    t.stringLiteral(src)
  )
}

function makeConst(t, localName, init) {
  return t.variableDeclaration('const', [
    t.variableDeclarator(t.identifier(localName), init)
  ])
}

function freezeNamespaceObject(t, localName) {
  return t.expressionStatement(
    t.callExpression(
      t.memberExpression(t.identifier('Object'), t.identifier('freeze')),
      [t.identifier(localName)]
    )
  )
}

function makeNamespaceObject(t, localName, members, value) {
  const properties = members.map((member) =>
    t.objectProperty(t.stringLiteral(member.name), value(member))
  )
  return makeConst(t, localName, t.objectExpression(properties))
}

function makeLazyMember(t, member, chunk, picked) {
  const source = t.stringLiteral(member.filepath)
  if (chunk) {
    const chunkName = chunk.replaceAll('[name]', member.name)
    t.addComment(source, 'leading', ` webpackChunkName: "${chunkName}" `)
  }
  const load = t.arrowFunctionExpression(
    [],
    t.callExpression(t.import(), [source])
  )
  const properties = Object.entries(picked).map(([key, value]) =>
    t.objectProperty(t.stringLiteral(key), t.valueToNode(value))
  )
  properties.push(t.objectProperty(t.identifier('load'), load))
  return t.objectExpression(properties)
}

module.exports = (core) => {
  const t = core.types
  return {
    visitor: {
      ImportDeclaration(ast, state) {
        const specifiers = ast.node.specifiers
        const error = (message) => ast.buildCodeFrameError(message)
        const { pattern, lazy, pick, chunk } = parseSource(
          ast.node.source.value
        )

        if (!glob.hasMagic(pattern)) {
          return
        }

        if (!lazy && (pick.length || chunk)) {
          throw error("The 'pick' and 'chunk' options require 'lazy'.")
        }
        if (pick.includes('default')) {
          throw error("The 'pick' option cannot pick 'default'.")
        }
        if (lazy && !specifiers.length) {
          throw error("The 'lazy' option requires import specifiers.")
        }

        const cwd = path.dirname(state.file.opts.filename)
        const members = find(cwd, pattern)

        // Record base dirs and picked files for bundler dependencies.
        const metadata = state.file.metadata
        metadata['import-glob'] ??= { directories: [], files: [] }
        metadata['import-glob'].directories.push(globBase(cwd, pattern))

        if (!specifiers.length) {
          ast.replaceWithMultiple(
            members.map((member) => {
              return t.importDeclaration([], t.stringLiteral(member.filepath))
            })
          )

          return
        }

        const lazyMember = (member) => {
          let picked = {}
          if (pick.length) {
            try {
              picked = pickExports(core, member.absolute, pick)
            } catch (e) {
              throw error(e.message)
            }
            metadata['import-glob'].files.push(member.absolute)
          }
          return makeLazyMember(t, member, chunk, picked)
        }

        const replacement = []

        for (const specifier of specifiers) {
          const type = specifier.type
          const localName = specifier.local.name

          if (type === 'ImportSpecifier') {
            const importedName = specifier.imported.name
            const member = members.find((m) => m.name === importedName)
            if (!member) {
              throw error(`The import '${importedName}' does not exist.`)
            }

            replacement.push(
              lazy
                ? makeConst(t, localName, lazyMember(member))
                : makeImport(t, localName, member.filepath)
            )
          } else if (
            type === 'ImportNamespaceSpecifier' ||
            type === 'ImportDefaultSpecifier'
          ) {
            if (lazy) {
              replacement.push(
                makeNamespaceObject(t, localName, members, lazyMember)
              )
            } else {
              for (const member of members) {
                replacement.push(makeImport(t, member.id, member.filepath))
              }
              replacement.push(
                makeNamespaceObject(t, localName, members, (member) =>
                  t.identifier(member.id)
                )
              )
            }
            replacement.push(freezeNamespaceObject(t, localName))
          }
        }

        ast.replaceWithMultiple(replacement)
      }
    }
  }
}
