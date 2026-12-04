const { resolve } = require('path')
const { transformSync: _transform } = require('@babel/core')
const test = require('ava').default

function transform(code) {
  return _transform(code, {
    babelrc: false,
    filename: __filename,
    sourceRoot: __dirname,
    plugins: [resolve(__dirname, '..')]
  }).code
}

function expection(expected) {
  const prefix = `${__filename}: `
  return {
    instanceOf: SyntaxError,
    message: (actual) => actual.slice(prefix.length).startsWith(expected)
  }
}

test('skips non-glob import statements', (t) => {
  t.is(
    transform("import foo from 'fixtures/multiple/foo.txt'"),
    `import foo from 'fixtures/multiple/foo.txt';`
  )
})

test('rewrites glob import statements', (t) => {
  t.is(
    transform("import { foo, bar } from './fixtures/multiple/*.txt'"),
    `import foo from "./fixtures/multiple/foo.txt";
import bar from "./fixtures/multiple/bar.txt";`
  )
})

test('throws if imports cannot be mapped', async (t) => {
  t.throws(
    () => transform("import { bill } from './fixtures/multiple/*.txt'"),
    expection("The import 'bill' does not exist.")
  )
})

test('normalizes import paths', (t) => {
  t.is(
    transform("import { foo } from '../test/fixtures/multiple/*.txt'"),
    'import foo from "./fixtures/multiple/foo.txt";'
  )
})

test('supports importing directories', (t) => {
  t.is(
    transform("import { multiple } from './fixtures/*'"),
    'import multiple from "./fixtures/multiple";'
  )
})

test('supports aliasing members', (t) => {
  t.is(
    transform("import { foo as baz } from './fixtures/multiple/*.txt'"),
    'import baz from "./fixtures/multiple/foo.txt";'
  )
})

test('supports aliasing namespace', (t) => {
  t.regex(
    transform("import * as members from './fixtures/multiple/*.txt'"),
    new RegExp(
      [
        'import _[a-z0-9]* from "./fixtures/multiple/bar.txt";',
        'import _[a-z0-9]* from "./fixtures/multiple/foo.txt";',
        'const members = {',
        '  "bar": _[a-z0-9]*,',
        '  "foo": _[a-z0-9]*',
        '};',
        'Object.freeze\\(members\\);'
      ].join('\n')
    )
  )
})

test('supports default import', (t) => {
  t.regex(
    transform("import members from './fixtures/multiple/*.txt'"),
    new RegExp(
      [
        'import _[a-z0-9]* from "./fixtures/multiple/bar.txt";',
        'import _[a-z0-9]* from "./fixtures/multiple/foo.txt";',
        'const members = {',
        '  "bar": _[a-z0-9]*,',
        '  "foo": _[a-z0-9]*',
        '};',
        'Object.freeze\\(members\\);'
      ].join('\n')
    )
  )
})

test('supports side-effect only imports', (t) => {
  t.is(
    transform("import './fixtures/multiple/*.txt'"),
    `import "./fixtures/multiple/bar.txt";
import "./fixtures/multiple/foo.txt";`
  )
})

test('records glob base directories in file metadata', (t) => {
  const { metadata } = _transform(
    "import { foo } from './fixtures/multiple/*.txt'",
    {
      babelrc: false,
      filename: __filename,
      sourceRoot: __dirname,
      plugins: [resolve(__dirname, '..')]
    }
  )
  t.deepEqual(metadata['import-glob'], {
    directories: [resolve(__dirname, 'fixtures/multiple')],
    files: []
  })
})

test('keeps ? wildcards that are not a query', (t) => {
  t.is(
    transform("import { o as foo } from './fixtures/multiple/fo?.txt'"),
    'import foo from "./fixtures/multiple/foo.txt";'
  )
})

test('lazy default import emits load functions', (t) => {
  t.is(
    transform("import members from './fixtures/multiple/*.txt?lazy'"),
    `const members = {
  "bar": {
    load: () => import("./fixtures/multiple/bar.txt")
  },
  "foo": {
    load: () => import("./fixtures/multiple/foo.txt")
  }
};
Object.freeze(members);`
  )
})

test('lazy named import emits a single member', (t) => {
  t.is(
    transform("import { foo as f } from './fixtures/multiple/*.txt?lazy'"),
    `const f = {
  load: () => import("./fixtures/multiple/foo.txt")
};`
  )
})

test('lazy chunk option adds webpack chunk names', (t) => {
  t.is(
    transform(
      "import * as members from './fixtures/lazy/*/*.ts?lazy&chunk=chunks/[name]'"
    ),
    `const members = {
  "a/one": {
    load: () => import(/* webpackChunkName: "chunks/a/one" */"./fixtures/lazy/a/one.ts")
  },
  "a/two": {
    load: () => import(/* webpackChunkName: "chunks/a/two" */"./fixtures/lazy/a/two.ts")
  }
};
Object.freeze(members);`
  )
})

test('lazy pick inlines static exports', (t) => {
  t.is(
    transform(
      "import members from './fixtures/lazy/*/*.ts?lazy&pick=attributes,selected,hidden'"
    ),
    `const members = {
  "a/one": {
    "attributes": {
      a: 1,
      b: "two",
      c: ["x", "y"]
    },
    "selected": true,
    load: () => import("./fixtures/lazy/a/one.ts")
  },
  "a/two": {
    "attributes": {
      a: 2
    },
    load: () => import("./fixtures/lazy/a/two.ts")
  }
};
Object.freeze(members);`
  )
})

test('lazy pick records picked files in file metadata', (t) => {
  const { metadata } = _transform(
    "import members from './fixtures/lazy/*/*.ts?lazy&pick=attributes'",
    {
      babelrc: false,
      filename: __filename,
      sourceRoot: __dirname,
      plugins: [resolve(__dirname, '..')]
    }
  )
  t.deepEqual(metadata['import-glob'], {
    directories: [resolve(__dirname, 'fixtures/lazy')],
    files: [
      resolve(__dirname, 'fixtures/lazy/a/one.ts'),
      resolve(__dirname, 'fixtures/lazy/a/two.ts')
    ]
  })
})

test('lazy pick throws on non-static values', (t) => {
  t.throws(
    () =>
      transform(
        "import { dynamic } from './fixtures/invalid/*.ts?lazy&pick=attributes'"
      ),
    expection(
      `Cannot pick 'attributes' from ${resolve(__dirname, 'fixtures/invalid/dynamic.ts')}:1: value is not statically evaluable.`
    )
  )
})

test('lazy pick throws on non-const exports', (t) => {
  t.throws(
    () =>
      transform(
        "import { mutable } from './fixtures/invalid/*.ts?lazy&pick=attributes'"
      ),
    expection(
      `Cannot pick 'attributes' from ${resolve(__dirname, 'fixtures/invalid/mutable.ts')}:1: must be a const with a value.`
    )
  )
})

for (const member of ['fn', 'klass', 'destructured']) {
  test(`lazy pick throws on ${member} exports`, (t) => {
    t.throws(
      () =>
        transform(
          `import { ${member} } from './fixtures/invalid/*.ts?lazy&pick=attributes'`
        ),
      expection(
        `Cannot pick 'attributes' from ${resolve(__dirname, `fixtures/invalid/${member}.ts`)}:1: must be a const with a value.`
      )
    )
  })
}

test('lazy pick cannot pick default', (t) => {
  t.throws(
    () =>
      transform(
        "import members from './fixtures/lazy/*/*.ts?lazy&pick=attributes,default'"
      ),
    expection("The 'pick' option cannot pick 'default'.")
  )
})

test('pick and chunk require lazy', (t) => {
  t.throws(
    () =>
      transform("import members from './fixtures/lazy/*/*.ts?pick=attributes'"),
    expection("The 'pick' and 'chunk' options require 'lazy'.")
  )
})

test('lazy requires specifiers', (t) => {
  t.throws(
    () => transform("import './fixtures/multiple/*.txt?lazy'"),
    expection("The 'lazy' option requires import specifiers.")
  )
})
