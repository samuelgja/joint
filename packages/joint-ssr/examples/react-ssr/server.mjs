import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { createServer as createViteServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const JOINT_REACT_NODE_MODULES = path.join(REPO_ROOT, 'packages/joint-react/node_modules');
const PORT = Number(process.env.PORT ?? 4102);

const ALIAS_MAP = {
  '@joint/react/server': path.join(REPO_ROOT, 'packages/joint-react/dist/esm/server.js'),
  '@joint/react/styles.css': path.join(REPO_ROOT, 'packages/joint-react/dist/styles.css'),
  '@joint/react': path.join(REPO_ROOT, 'packages/joint-react/dist/esm/index.js'),
  '@joint/ssr/install': path.join(REPO_ROOT, 'packages/joint-ssr/dist/install.js'),
  '@joint/ssr/flag': path.join(REPO_ROOT, 'packages/joint-ssr/dist/flag.js'),
  '@joint/ssr': path.join(REPO_ROOT, 'packages/joint-ssr/dist/index.js'),
};

async function loadServerRenderer() {
  // Install the SSR DOM shim and register the server paper renderer before
  // any module pulls in @joint/core.
  await import(ALIAS_MAP['@joint/react/server']);
  const outFile = path.join(REPO_ROOT, 'packages/joint-react/.ssr-demo-entry.mjs');
  await esbuild.build({
    entryPoints: [path.join(__dirname, 'src/entry-server.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: outFile,
    packages: 'external',
    treeShaking: false,
    logLevel: 'error',
    plugins: [
      {
        name: 'bundle-local-app-and-joint-react',
        setup(build) {
          build.onResolve({ filter: /^(@joint\/react|@joint\/ssr)(\/.*)?$/ }, (args) => {
            const target = ALIAS_MAP[args.path];
            return target ? { path: target } : null;
          });
        },
      },
    ],
  });
  try {
    const mod = await import(`${outFile}?t=${Date.now()}`);
    return mod.render;
  } finally {
    fs.rmSync(outFile, { force: true });
  }
}

async function start() {
  const render = await loadServerRenderer();
  const vite = await createViteServer({
    root: __dirname,
    server: {
      middlewareMode: true,
      fs: { allow: [REPO_ROOT] },
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: Object.entries(ALIAS_MAP).map(([find, replacement]) => ({ find, replacement })),
    },
    appType: 'custom',
  });

  const server = http.createServer((req, res) => {
    if (req.url === '/joint-react.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(fs.readFileSync(ALIAS_MAP['@joint/react/styles.css'], 'utf8'));
      return;
    }
    if (req.url === '/demo.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(fs.readFileSync(path.resolve(__dirname, 'src/styles.css'), 'utf8'));
      return;
    }
    vite.middlewares(req, res, async () => {
      try {
        const url = req.url ?? '/';
        let template = fs.readFileSync(path.resolve(__dirname, 'index.html'), 'utf8');
        template = await vite.transformIndexHtml(url, template);
        const appHtml = render();
        const html = template.replace('<!--ssr-outlet-->', () => appHtml);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      } catch (error) {
        vite.ssrFixStacktrace(error);
        console.error(error);
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(error instanceof Error ? error.stack : String(error));
      }
    });
  });

  server.listen(PORT, () => {
    console.log(`@joint/react SSR demo running at http://localhost:${PORT}`);
  });
}

start();
