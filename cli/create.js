#!/usr/bin/env node

/**
 * create-stripe-billing-kit
 *
 * Usage:
 *   npx create-stripe-billing-kit
 *   npx create-stripe-billing-kit --target ./my-app
 *   pnpm dlx create-stripe-billing-kit
 *
 * What it does:
 * 1. Copies all kit files into your existing Next.js project (or target dir).
 *    Code goes in src/ if your project uses it.
 * 2. Checks for required dependencies and prints the install command
 * 3. Prints next steps
 */

const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

// ─── Parse args ───────────────────────────────────────────────────────────────

const args = process.argv.slice(2)
const targetIndex = args.indexOf('--target')
const targetArg = targetIndex !== -1 ? args[targetIndex + 1] : null
const targetDir = targetArg
  ? path.resolve(process.cwd(), targetArg)
  : process.cwd()

// ─── Detect src directory ─────────────────────────────────────────────────────

const inTarget = (...parts) => path.join(targetDir, ...parts)

/**
 * Next.js ignores src/app when a top-level app folder exists, so adding one to
 * a src project would hide the whole app. Kit code goes in src/ instead.
 */
const usesSrcDir =
  !fs.existsSync(inTarget('app')) &&
  !fs.existsSync(inTarget('pages')) &&
  (fs.existsSync(inTarget('src', 'app')) || fs.existsSync(inTarget('src', 'pages')))

const hadBothAppFolders = fs.existsSync(inTarget('app')) && fs.existsSync(inTarget('src', 'app'))

const codeDir = usesSrcDir ? inTarget('src') : targetDir

// Everything else (docs, supabase, config files) stays in the project root.
const CODE_FOLDERS = ['app', 'components', 'hooks', 'lib', 'types']

// ─── Detect package manager ───────────────────────────────────────────────────

function detectPackageManager() {
  if (fs.existsSync(path.join(targetDir, 'pnpm-lock.yaml'))) return 'pnpm'
  if (fs.existsSync(path.join(targetDir, 'yarn.lock'))) return 'yarn'
  return 'npm'
}

// ─── Detect versions ──────────────────────────────────────────────────────────

/** Major version of a package in the target project, or null if not installed. */
function majorVersion(name) {
  try {
    const file = path.join(targetDir, 'node_modules', name, 'package.json')
    return parseInt(JSON.parse(fs.readFileSync(file, 'utf8')).version, 10)
  } catch {
    // Not installed yet. Fall back to the range in package.json.
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8'))
  const range = pkg.dependencies?.[name] || pkg.devDependencies?.[name]
  if (!range) return null
  const match = range.match(/\d+/)
  return match ? parseInt(match[0], 10) : Infinity // e.g. "latest"
}

// ─── Copy files recursively ───────────────────────────────────────────────────

// These need more than a plain copy. See setUpStyles() and setUpSessionRefresh().
const HANDLED_SEPARATELY = [
  path.join(codeDir, 'app', 'globals.css'),
  inTarget('middleware.ts'),
]

function copyTemplate(templateDir) {
  for (const folder of CODE_FOLDERS) {
    const src = path.join(templateDir, folder)
    if (fs.existsSync(src)) copyDir(src, path.join(codeDir, folder))
  }
  copyDir(templateDir, targetDir, CODE_FOLDERS)
}

/** Kit files that mention code paths need adjusting for src projects. */
function readTemplateFile(file) {
  const content = fs.readFileSync(file)
  if (!usesSrcDir) return content
  if (path.basename(file) === 'vercel.json') return content.toString().replace('"app/', '"src/app/')
  if (path.basename(file) === 'tsconfig.json') return content.toString().replace('"./*"', '"./src/*"')
  return content
}

function copyDir(src, dest, skip = []) {
  fs.mkdirSync(dest, { recursive: true })
  const entries = fs.readdirSync(src, { withFileTypes: true })

  for (const entry of entries) {
    if (skip.includes(entry.name)) continue
    const srcPath = path.join(src, entry.name)
    const destPath = path.join(dest, entry.name)
    if (HANDLED_SEPARATELY.includes(destPath)) continue

    if (entry.isDirectory()) {
      copyDir(srcPath, destPath)
    } else {
      // Don't overwrite existing files unless they're kit-specific
      if (!fs.existsSync(destPath) || entry.name === '.env.example') {
        fs.writeFileSync(destPath, readTemplateFile(srcPath))
        console.log(`  ✓ ${path.relative(targetDir, destPath)}`)
      } else {
        console.log(`  ~ skipped (exists): ${path.relative(targetDir, destPath)}`)
      }
    }
  }
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const THEME_IMPORT = '@import "./billing-kit.css";'

/**
 * Adds the kit's theme to the project's stylesheet.
 * Returns a warning if the user has to finish the setup by hand.
 */
function setUpStyles(templateDir) {
  const cssPath = path.join(codeDir, 'app', 'globals.css')
  const cssName = path.relative(targetDir, cssPath)
  const tailwind = majorVersion('tailwindcss')

  if (tailwind === null || tailwind < 4) {
    const found = tailwind === null ? 'Tailwind CSS is not installed' : `This project uses Tailwind CSS ${tailwind}`
    return `${found}, and the kit's styles need version 4.\n     See "Styling" in docs/SETUP.md.`
  }

  if (!fs.existsSync(cssPath)) {
    fs.copyFileSync(path.join(templateDir, 'app', 'globals.css'), cssPath)
    console.log(`  ✓ ${cssName}`)
    return null
  }

  const css = fs.readFileSync(cssPath, 'utf8')
  if (css.includes('billing-kit.css')) return null

  // Right after Tailwind, so the project's own theme still wins.
  const tailwindImport = /^[ \t]*@import\s+["']tailwindcss["'][^;\n]*;?[ \t]*$/m
  if (!tailwindImport.test(css)) {
    return `Couldn't find the Tailwind import in ${cssName}.\n     Add this line after it: ${THEME_IMPORT}`
  }
  fs.writeFileSync(cssPath, css.replace(tailwindImport, (line) => `${line}\n${THEME_IMPORT}`))
  console.log(`  ✓ ${cssName} (added the billing kit theme import)`)
  return null
}

// ─── Session refresh ──────────────────────────────────────────────────────────

/** Next.js 16 renamed middleware.ts to proxy.ts, and fails if both exist. */
function setUpSessionRefresh(templateDir) {
  const existing = ['proxy.ts', 'proxy.js', 'middleware.ts', 'middleware.js']
    .find((file) => fs.existsSync(path.join(codeDir, file)))
  const source = fs.readFileSync(path.join(templateDir, 'middleware.ts'), 'utf8')

  if (existing) {
    if (fs.readFileSync(path.join(codeDir, existing), 'utf8').includes('@supabase/ssr')) return null
    return `You already have ${existing}, so the kit's Supabase session refresh was not added.\n     Merge it in from: https://github.com/cfetterolf37/stripe-billing-kit/blob/main/middleware.ts`
  }

  const useProxy = majorVersion('next') >= 16
  const file = useProxy ? 'proxy.ts' : 'middleware.ts'
  const content = useProxy
    ? source.replace('export async function middleware(', 'export async function proxy(').replace(' * Middleware\n', ' * Proxy (called middleware before Next.js 16)\n')
    : source
  const destPath = path.join(codeDir, file)
  fs.writeFileSync(destPath, content)
  console.log(`  ✓ ${path.relative(targetDir, destPath)}`)
  return null
}

// ─── Project layout checks ────────────────────────────────────────────────────

/** The kit's imports look like '@/lib/...', so '@/*' must point at its code. */
function checkImportAlias() {
  const file = ['tsconfig.json', 'jsconfig.json'].find((name) => fs.existsSync(inTarget(name)))
  const match = file && fs.readFileSync(inTarget(file), 'utf8').match(/"@\/\*"\s*:\s*\[\s*"([^"]+)"/)
  const expected = usesSrcDir ? './src/*' : './*'
  if (match && path.posix.normalize(match[1]) === path.posix.normalize(expected)) return null
  return `The kit's imports need this in "paths" in ${file || 'tsconfig.json'}:\n     "@/*": ["${expected}"]`
}

function checkDuplicateApp() {
  if (!hadBothAppFolders) return null
  return 'This project has both app/ and src/app/. Next.js ignores src/app/ when app/ exists.\n     If an earlier version of this kit created app/, move your changes out and delete it.'
}

// ─── Check for existing Next.js project ──────────────────────────────────────

function checkNextProject() {
  const pkgPath = path.join(targetDir, 'package.json')
  if (!fs.existsSync(pkgPath)) {
    console.warn('\n  ⚠  No package.json found.')
    console.warn('     Run this inside an existing Next.js project, or use --target to point to one.')
    process.exit(1)
  }

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  const hasNext = pkg.dependencies?.next || pkg.devDependencies?.next
  if (!hasNext) {
    console.warn('\n  ⚠  This does not appear to be a Next.js project (no "next" dependency found).')
    console.warn('     The kit requires Next.js 15+ with the App Router.')
  }
}

// ─── Required dependencies ────────────────────────────────────────────────────

const REQUIRED_DEPS = [
  'stripe',
  '@supabase/supabase-js',
  '@supabase/ssr',
  'clsx',
  'tailwind-merge',
]

// Newer Stripe releases change the typed apiVersion and fail to compile against
// lib/stripe/client.ts. Update both together.
const VERSION_PINS = {
  stripe: '~22.2.0',
}

function checkDependencies() {
  const pkgPath = path.join(targetDir, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  const installed = {
    ...pkg.dependencies,
    ...pkg.devDependencies,
  }

  return REQUIRED_DEPS
    .filter((dep) => !installed[dep])
    .map((dep) => (VERSION_PINS[dep] ? `${dep}@${VERSION_PINS[dep]}` : dep))
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n  Stripe Billing Kit\n')
  console.log('  Scaffolding files into:', targetDir)
  console.log()

  checkNextProject()

  // Source: the kit's template directory (relative to this script)
  const templateDir = path.join(__dirname, '..', 'template')

  if (!fs.existsSync(templateDir)) {
    console.error('  ✗ Template directory not found. Package may be corrupted.')
    process.exit(1)
  }

  // Copy all template files
  console.log('  Copying files:')
  copyTemplate(templateDir)
  const warnings = [
    setUpStyles(templateDir),
    setUpSessionRefresh(templateDir),
    checkImportAlias(),
    checkDuplicateApp(),
  ].filter(Boolean)

  // Check missing dependencies
  const missing = checkDependencies()
  const pm = detectPackageManager()

  console.log('\n  Done.\n')

  for (const warning of warnings) {
    console.log(`  ⚠  ${warning}\n`)
  }

  if (missing.length > 0) {
    const installCmd = {
      npm: `npm install ${missing.join(' ')}`,
      pnpm: `pnpm add ${missing.join(' ')}`,
      yarn: `yarn add ${missing.join(' ')}`,
    }[pm]

    console.log('  Install required dependencies:')
    console.log(`\n    ${installCmd}\n`)
  }

  console.log('  Next steps:')
  console.log('    1. cp .env.example .env.local')
  console.log('    2. Fill in .env.local (see docs/SETUP.md for where to find each value)')
  console.log('    3. supabase db push  (or run migrations in Supabase SQL Editor)')
  console.log('    4. stripe listen --forward-to localhost:3000/api/stripe/webhooks')
  console.log('    5. npm run dev\n')
  console.log('  Full setup guide: docs/SETUP.md')
  console.log('  Webhook guide:    docs/WEBHOOKS.md\n')
}

main().catch((err) => {
  console.error('\n  Error:', err.message)
  process.exit(1)
})
