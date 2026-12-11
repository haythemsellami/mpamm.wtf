// `bun lint` is a canary-only subcommand (absent through stable 1.4.5). On a Bun without it the CLI falls
// through to this package.json script, so the guard env var turns that recursion into one clear error.
if (process.env.MPAMM_LINT_GUARD) {
  console.error(`error: this Bun (${Bun.version}) has no \`bun lint\` subcommand; it ships in canary only (\`bun upgrade --canary\`). check/test/build need only Bun >= 1.4.4.`);
  process.exit(1);
}
const { exitCode } = Bun.spawnSync(['bun', 'lint', '--no-script', ...process.argv.slice(2)], { stdio: ['inherit', 'inherit', 'inherit'], env: { ...process.env, MPAMM_LINT_GUARD: '1' } });
process.exit(exitCode);
