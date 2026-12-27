// Tiny local web server for the test page. Run with: npm test
// (Chrome does not let extensions work on file:// pages by default.)
// It only listens on this computer and serves only the test page.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const PORT = 8080;
const page = new URL('./index.html', import.meta.url);

createServer(async (request, response) => {
  if (request.url.split('?')[0] !== '/') {
    response.writeHead(404).end('Not found');
    return;
  }
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(await readFile(page));
})
  .on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. Is the test page already running?` : err);
    process.exitCode = 1;
  })
  .listen(PORT, '127.0.0.1', () => console.log(`Open this address in Chrome: http://localhost:${PORT}  (stop: Ctrl+C)`));
