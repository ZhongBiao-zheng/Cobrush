// 把 web/src/lib/changelog.ts 导出成静态 JSON，随 web/dist 打进发布包。
// 应用内更新确认弹窗直接从已下载的新版包里读取更新内容，不依赖 GitHub 网络。
import { writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const webDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const result = await build({
  configFile: false,
  root: webDir,
  logLevel: 'silent',
  build: {
    write: false,
    minify: false,
    lib: {
      entry: join(webDir, 'src', 'lib', 'changelog.ts'),
      formats: ['es'],
    },
  },
});

const outputs = Array.isArray(result) ? result.flatMap((entry) => entry.output) : result.output;
const chunk = outputs.find((item) => item.type === 'chunk');
if (!chunk) throw new Error('export-changelog: 构建未产出模块代码');

const moduleUrl = `data:text/javascript;base64,${Buffer.from(chunk.code, 'utf8').toString('base64')}`;
const { CHANGELOG } = await import(moduleUrl);
if (!Array.isArray(CHANGELOG) || CHANGELOG.length === 0) {
  throw new Error('export-changelog: CHANGELOG 为空');
}

const entries = CHANGELOG.map(({ version, date, headline, changes }) => ({
  version,
  date,
  headline,
  changes: Array.isArray(changes)
    ? changes.map(({ kind, text }) => ({ kind, text }))
    : [],
}));

await writeFile(join(webDir, 'dist', 'changelog.json'), `${JSON.stringify(entries)}\n`, 'utf8');
