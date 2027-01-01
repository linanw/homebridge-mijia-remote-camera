import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const helper = path.join(root, 'helpers', 'xiaobai-ptz');
const bin = path.join(root, 'bin');
const licenses = path.join(bin, 'xiaobai-licenses');
const env = { ...process.env, CGO_ENABLED: '0', GOOS: 'linux' };
function go(args, extra = {}) {
  const result = spawnSync('go', args, { cwd: helper, env: { ...env, ...extra }, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw result.error ?? new Error(result.stderr || 'Go build failed');
  return result.stdout.trim();
}

await mkdir(licenses, { recursive: true });
const modules = go(['list', '-mod=readonly', '-deps', '-f', '{{with .Module}}{{if not .Main}}{{.Path}}\t{{.Dir}}{{end}}{{end}}', '.']);
const roots = new Map(modules.split('\n').filter(Boolean).map(line => line.split('\t')));
roots.set('go-standard-library', go(['env', 'GOROOT']));
for (const [name, dir] of roots) {
  const dest = path.join(licenses, name.replaceAll('/', '_'));
  await mkdir(dest, { recursive: true });
  for (const file of ['LICENSE', 'NOTICE', 'PATENTS']) {
    const source = path.join(dir, file);
    if (await stat(source).then(item => item.isFile(), () => false)) {
      const target = path.join(dest, file);
      await chmod(target, 0o644).catch(error => { if (error.code !== 'ENOENT') throw error; });
      await writeFile(target, await readFile(source));
    }
  }
}
for (const [arch, goArch] of [['x64', 'amd64'], ['arm64', 'arm64']]) {
  go(['build', '-mod=readonly', '-trimpath', '-ldflags=-s -w', '-o', path.join(bin, `xiaobai-step-linux-${arch}`), '.'], { GOARCH: goArch });
}
