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
 * 1. Copies all kit files into your existing Next.js project (or target dir)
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
const HANDLED_SEPARATELY = ['middleware.ts', path.join('app', 'globals.css')]

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true })
  const entries = fs.readdirSync(src, { withFileTypes: true })

  for (const entry of entries) {
    const srcPath = path.join(src, entry.name)
    const destPath = path.join(dest, entry.name)
    if (HANDLED_SEPARATELY.includes(path.relative(targetDir, destPath))) continue

    if (entry.isDirectory()) {
      copyDir(srcPath, destPath)
    } else {
      // Don't overwrite existing files unless they're kit-specific
      if (!fs.existsSync(destPath) || entry.name === '.env.example') {
        fs.copyFileSync(srcPath, destPath)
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
  const cssPath = path.join(targetDir, 'app', 'globals.css')
  const tailwind = majorVersion('tailwindcss')

  if (tailwind === null || tailwind < 4) {
    const found = tailwind === null ? 'Tailwind CSS is not installed' : `This project uses Tailwind CSS ${tailwind}`
    return `${found}, and the kit's styles need version 4.\n     See "Styling" in docs/SETUP.md.`
  }

  if (!fs.existsSync(cssPath)) {
    fs.copyFileSync(path.join(templateDir, 'app', 'globals.css'), cssPath)
    console.log('  ✓ app/globals.css')
    return null
  }

  const css = fs.readFileSync(cssPath, 'utf8')
  if (css.includes('billing-kit.css')) return null

  // Right after Tailwind, so the project's own theme still wins.
  const tailwindImport = /^[ \t]*@import\s+["']tailwindcss["'][^;\n]*;?[ \t]*$/m
  if (!tailwindImport.test(css)) {
    return `Couldn't find the Tailwind import in app/globals.css.\n     Add this line after it: ${THEME_IMPORT}`
  }
  fs.writeFileSync(cssPath, css.replace(tailwindImport, (line) => `${line}\n${THEME_IMPORT}`))
  console.log('  ✓ app/globals.css (added the billing kit theme import)')
  return null
}

// ─── Session refresh ──────────────────────────────────────────────────────────

/** Next.js 16 renamed middleware.ts to proxy.ts, and fails if both exist. */
function setUpSessionRefresh(templateDir) {
  const existing = ['proxy.ts', 'proxy.js', 'middleware.ts', 'middleware.js']
    .find((file) => fs.existsSync(path.join(targetDir, file)))
  const source = fs.readFileSync(path.join(templateDir, 'middleware.ts'), 'utf8')

  if (existing) {
    if (fs.readFileSync(path.join(targetDir, existing), 'utf8').includes('@supabase/ssr')) return null
    return `You already have ${existing}, so the kit's Supabase session refresh was not added.\n     Merge it in from: https://github.com/cfetterolf37/stripe-billing-kit/blob/main/middleware.ts`
  }

  const useProxy = majorVersion('next') >= 16
  const file = useProxy ? 'proxy.ts' : 'middleware.ts'
  const content = useProxy
    ? source.replace('export async function middleware(', 'export async function proxy(').replace(' * Middleware\n', ' * Proxy (called middleware before Next.js 16)\n')
    : source
  fs.writeFileSync(path.join(targetDir, file), content)
  console.log(`  ✓ ${file}`)
  return null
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
  copyDir(templateDir, targetDir)
  const warnings = [setUpStyles(templateDir), setUpSessionRefresh(templateDir)].filter(Boolean)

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
