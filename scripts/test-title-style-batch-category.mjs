// 回归：① Reeden「标题样式」(readerTitleStyle) 应被判为收藏库资源而非应用主题；
// ② 上传确认区「本批分类」应能把一组分类合并进主题/字体/收藏记录。
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const app = await readFile(new URL('../site/app.js', import.meta.url), 'utf8');
const shell = await readFile(new URL('../site/shell.jsx', import.meta.url), 'utf8');
const css = await readFile(new URL('../site/styles.css', import.meta.url), 'utf8');

// 抽取 redPartKind（纯函数，依赖 previewRole 兜底，这里给桩）。
function slice(name) {
  const start = app.indexOf(name);
  assert.ok(start >= 0, '找不到 ' + name);
  let paren = 0, brace = -1;
  for (let i = start; i < app.length; i++) {
    const c = app[i];
    if (c === '(') paren++;
    else if (c === ')') paren--;
    else if (c === '{' && paren <= 0) { brace = i; break; }
  }
  let depth = 0, i = brace;
  for (; i < app.length; i++) {
    if (app[i] === '{') depth++;
    else if (app[i] === '}') { depth--; if (!depth) { i++; break; } }
  }
  return app.slice(start, i);
}
const ctx = {
  previewRole: () => '',
  String, Number, Boolean, Array, Object, Map, Set, JSON, Math, RegExp,
};
vm.createContext(ctx);
vm.runInContext(slice('function redPartKind') + '\nglobalThis.redPartKind=redPartKind;', ctx);
const {redPartKind} = ctx;

// ① 标题样式：公开头 resourceType、文件名兜底两条路径都要认。
assert.equal(redPartKind([], {header: {resourceType: 'readerTitleStyle'}, container_format: 'red_private_v2'}), 'titleStyle',
  'readerTitleStyle 公开头应判为标题样式');
assert.equal(redPartKind([], {source_name: '标题样式 - 克莱因蓝·自制标题-love me.red', container_format: 'red_private_v2'}), 'titleStyle',
  '文件名「标题样式 - 」应兜底判为标题样式');
assert.equal(redPartKind([], {source_name: '自制标题-测试.red', container_format: 'red_private_v2'}), 'titleStyle',
  '文件名「自制标题」应兜底判为标题样式');
// 不能误伤正常主题 / 高亮 / 图集。
assert.equal(redPartKind([], {header: {resourceType: 'themeBundle'}, container_format: 'red_private_v2', source_name: '蓝色主题.red'}), '',
  '普通加密主题不能被当标题样式');
assert.equal(redPartKind([], {header: {resourceType: 'highlightRule'}, source_name: '高亮规则 - 标题高亮.red'}), 'highlight',
  '高亮包不能被标题样式规则抢走');
assert.equal(redPartKind([], {header: {resourceType: 'coverGallery'}}), 'gallery', '图集不能被抢走');

// redAssetCategory 要把 titleStyle 映射到收藏库分类。
assert.ok(app.includes('if (kind === "titleStyle") return "标题样式"'), '收藏库分类映射缺失');
assert.ok(app.includes('["图集", "高亮", "阅读主题", "标题样式"].includes(category)'), '主分类要认标题样式');
assert.ok(shell.includes('id="batchImportCategory"'), '上传工具栏缺少本批分类输入框');
assert.ok(css.includes('.batch-category-label'), '缺少本批分类输入框样式');

// ② 本批分类解析：逗号/顿号/分号/空格分隔，去重去空。
const batchCtx = {String, Array, Set};
vm.createContext(batchCtx);
const batchFn = slice('function batchImportCategories') + '\n' + slice('function withBatchCategories');
vm.runInContext(batchFn + '\nglobalThis.api={batchImportCategories,withBatchCategories};', batchCtx);
// 用可变 DOM 桩模拟输入框。
batchCtx.$ = () => ({value: '蓝色系，护眼、深色; 复古 护眼'});
assert.deepEqual(
  JSON.parse(JSON.stringify(batchCtx.api.batchImportCategories())),
  ['蓝色系', '护眼', '深色', '复古'],
  '分隔符应拆分且去重'
);
batchCtx.$ = () => ({value: '  '});
assert.deepEqual(JSON.parse(JSON.stringify(batchCtx.api.batchImportCategories())), [], '空白应返回空数组');
batchCtx.$ = () => ({value: 'A, B'});
assert.deepEqual(
  JSON.parse(JSON.stringify(batchCtx.api.withBatchCategories(['B', '原有']))),
  ['B', '原有', 'A'],
  '指定分类应并入原有且去重'
);
// 三处入库都要写入指定分类。
for (const marker of [
  'categories: withBatchCategories([',
  'tags: withBatchCategories([])',
  'style: analysis.style || batchImportCategories()[0]',
]) {
  assert.ok(app.includes(marker), '入库缺少指定分类写入：' + marker);
}

console.log('PASS: 标题样式判为收藏库资源（readerTitleStyle/文件名兜底，不误伤主题/高亮/图集），本批分类解析与三处入库写入正确。');
