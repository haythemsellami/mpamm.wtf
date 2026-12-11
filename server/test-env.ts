// bun test shares one process: config reads API_PORT on its first import, so an
// earlier suite would pin the fixed dev port for every server a later one boots.
process.env.API_PORT = '0';
// config.ts reads the env once, at load. mockModule snapshots a module's real exports the first time it is touched,
// so load config now, under the process env, before any test stubs one.
await import('./src/config.ts');
