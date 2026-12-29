import { execFileSync } from 'child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join, resolve } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const ROOT = resolve(__dirname, '../..')
const THEME_IMPORT = '@import "./billing-kit.css";'
let dir: string
let app: string

/** Lays the files out like the published package, next to an empty app. */
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'billing-kit-'))
  app = join(dir, 'app-under-test')
  mkdirSync(app, { recursive: true })
  cpSync(join(ROOT, 'cli'), join(dir, 'cli'), { recursive: true })
  for (const item of ['app', 'lib', 'docs', 'middleware.ts', 'vercel.json', '.env.example']) {
    cpSync(join(ROOT, item), join(dir, 'template', item), { recursive: true })
  }
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

function install(deps: Record<string, string>, files: Record<string, string> = {}) {
  writeFileSync(join(app, 'package.json'), JSON.stringify({ dependencies: deps }))
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(app, name)), { recursive: true })
    writeFileSync(join(app, name), content)
  }
  return execFileSync('node', [join(dir, 'cli/create.js'), '--target', app], { encoding: 'utf8' })
}

const read = (file: string) => readFileSync(join(app, file), 'utf8')
const V4 = { next: '16.0.0', tailwindcss: '^4' }

describe('styles', () => {
  it('adds the theme right after Tailwind and keeps the existing CSS', () => {
    install(V4, { 'app/globals.css': '@import "tailwindcss";\n\nbody { color: red; }\n' })
    expect(read('app/globals.css')).toBe(`@import "tailwindcss";\n${THEME_IMPORT}\n\nbody { color: red; }\n`)
    expect(existsSync(join(app, 'app/billing-kit.css'))).toBe(true)
  })

  it('does not add the theme twice', () => {
    install(V4, { 'app/globals.css': "@import 'tailwindcss';\n" })
    install(V4)
    expect(read('app/globals.css').split(THEME_IMPORT)).toHaveLength(2)
  })

  it('creates globals.css when there is none', () => {
    install(V4)
    expect(read('app/globals.css')).toContain(THEME_IMPORT)
  })

  it('leaves Tailwind 3 projects alone and explains what to do', () => {
    const css = '@tailwind base;\n'
    const out = install({ next: '15.0.0', tailwindcss: '^3.4.0' }, { 'app/globals.css': css })
    expect(read('app/globals.css')).toBe(css)
    expect(out).toContain('uses Tailwind CSS 3')
  })
})

describe('session refresh', () => {
  it('installs middleware.ts on Next.js 15', () => {
    install({ next: '^15.0.0', tailwindcss: '^4' })
    expect(read('middleware.ts')).toContain('export async function middleware(')
    expect(existsSync(join(app, 'proxy.ts'))).toBe(false)
  })

  it('installs proxy.ts on Next.js 16', () => {
    install(V4)
    expect(read('proxy.ts')).toContain('export async function proxy(')
    expect(existsSync(join(app, 'middleware.ts'))).toBe(false)
  })

  it('does not add a second file when the project already has one', () => {
    const out = install(V4, { 'middleware.ts': 'export function middleware() {}\n' })
    expect(existsSync(join(app, 'proxy.ts'))).toBe(false)
    expect(read('middleware.ts')).toBe('export function middleware() {}\n')
    expect(out).toContain('You already have middleware.ts')
  })
})

describe('src directory', () => {
  const alias = (target: string) => JSON.stringify({ compilerOptions: { paths: { '@/*': [target] } } })
  const SRC_APP = {
    'src/app/globals.css': '@import "tailwindcss";\n',
    'src/app/page.tsx': 'export default function Home() { return null }\n',
    'tsconfig.json': alias('./src/*'),
  }

  it('puts code in src and never creates a top-level app folder', () => {
    const out = install(V4, SRC_APP)
    expect(existsSync(join(app, 'app'))).toBe(false)
    expect(existsSync(join(app, 'lib'))).toBe(false)
    expect(existsSync(join(app, 'src/app/api/stripe/webhooks/route.ts'))).toBe(true)
    expect(existsSync(join(app, 'src/lib/billing/sync.ts'))).toBe(true)
    expect(existsSync(join(app, 'src/proxy.ts'))).toBe(true)
    expect(read('src/app/globals.css')).toContain(THEME_IMPORT)
    expect(read('src/app/page.tsx')).toBe(SRC_APP['src/app/page.tsx'])
    expect(out).not.toContain('⚠')
  })

  it('keeps docs and config in the project root', () => {
    install(V4, SRC_APP)
    expect(existsSync(join(app, 'docs/SETUP.md'))).toBe(true)
    expect(existsSync(join(app, 'src/docs'))).toBe(false)
    expect(Object.keys(JSON.parse(read('vercel.json')).functions)).toEqual(['src/app/api/stripe/webhooks/route.ts'])
  })

  it('uses src for projects on the Pages Router in src', () => {
    install(V4, { 'src/pages/index.tsx': '', 'tsconfig.json': alias('./src/*') })
    expect(existsSync(join(app, 'app'))).toBe(false)
    expect(existsSync(join(app, 'src/app/layout.tsx'))).toBe(true)
  })

  it('uses the root when src has no Next.js routes', () => {
    install(V4, { 'src/utils.ts': '', 'tsconfig.json': alias('./*') })
    expect(existsSync(join(app, 'app/layout.tsx'))).toBe(true)
    expect(Object.keys(JSON.parse(read('vercel.json')).functions)).toEqual(['app/api/stripe/webhooks/route.ts'])
  })

  it('warns when app would hide src/app', () => {
    const out = install(V4, { ...SRC_APP, 'app/page.tsx': '' })
    expect(out).toContain('both app/ and src/app/')
  })

  it('warns when the import alias does not match', () => {
    expect(install(V4, { ...SRC_APP, 'tsconfig.json': alias('./*') })).toContain('"@/*": ["./src/*"]')
  })
})
