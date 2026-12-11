// bun test shares one process: config reads API_PORT on its first import, so an
// earlier suite would pin the fixed dev port for every server a later one boots.
process.env.API_PORT = '0';
