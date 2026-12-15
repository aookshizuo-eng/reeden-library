// 颜色自动分类的纯函数回归：低饱和/高饱和、白/黑/明亮/暗色要能分清，
// 阈值统一、互不抢。直接从 app.js 抽出这几个纯函数在 Node 里求值。
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
const root=fileURLToPath(new URL('..',import.meta.url));
const app=await readFile(new URL('../site/app.js',import.meta.url),'utf8');
// 截取从 DEFAULT_THEME_CATEGORIES 到 themeCategoryList 之前的纯函数区。
const start=app.indexOf('const DEFAULT_THEME_CATEGORIES');
const end=app.indexOf('function themeCategoryList(');
assert.ok(start>0&&end>start,'没找到色调分类函数区');
// 取色函数区：sampleToneFromPixels / prWarmFallback，依赖上面的 TONE 与 hueColorFamily。
const sampleStart=app.indexOf('function sampleToneFromPixels(');
const sampleEnd=app.indexOf('async function composeThemePreviewBlob');
assert.ok(sampleStart>0&&sampleEnd>sampleStart,'没找到取色函数区');
const slice=app.slice(start,end)+'\n'+app.slice(sampleStart,sampleEnd);
const context={};
vm.createContext(context);
vm.runInContext(slice+'\nglobalThis.__api={TONE,hueColorFamily,toneFamilies,themeToneCategory,themeToneCategories,sampleToneFromPixels};',context);
const {TONE,hueColorFamily,toneFamilies,themeToneCategory,themeToneCategories,sampleToneFromPixels}=context.__api;

// 构造 getImageData().data：每个像素 [r,g,b,255]。
const imageData=(...pixels)=>pixels.flatMap(([r,g,b])=>[r,g,b,255]);
const fill=(rgb,count)=>Array.from({length:count},()=>rgb);

const families=(light,saturation,extra={})=>
  toneFamilies({light,saturation,hueStrength:saturation>.25?1.4:0,colorFamily:hueColorFamily(200,saturation,light),warm:false,...extra});

// 色相边界：粉/玫红 320~355 必须归粉色系（守护甜心那种 335° 大片洋红不能再判红色）。
assert.equal(hueColorFamily(335,.6,.7),'粉色系','335° 应判粉色系');
assert.equal(hueColorFamily(350,.6,.7),'粉色系','350° 洋红应判粉色系');
assert.equal(hueColorFamily(359,.6,.7),'红色系','359° 回到红色系');
assert.equal(hueColorFamily(130,.6,.2),'绿色系','130° 深绿应判绿色系（绿荷潭）');
// 棕色：中低明度、中低饱和的红橙。0~15° 的低饱和暖色在棕灰底主题里占大头，
// 必须判棕色系，不能再塞进红色系或塌成灰色系。
assert.equal(hueColorFamily(20,.14,.35),'棕色系','20° 棕灰底应判棕色系');
assert.equal(hueColorFamily(8,.14,.35),'棕色系','8° 红棕应判棕色系');
assert.equal(hueColorFamily(30,.4,.4),'棕色系','30° 中饱和暖棕应判棕色系');
assert.equal(hueColorFamily(20,.8,.5),'橙色系','高饱和同色相是亮橙不是棕');
assert.equal(hueColorFamily(20,.4,.8),'橙色系','高明度同色相是浅橙不是棕');

// 明度极端值：白、黑、暗、明亮要各自分辨，不被色相带跑。
assert.ok(families(.93,.05).includes('白色系'),'接近白应打白色系');
assert.ok(families(.05,.05).includes('黑色系'),'接近黑应打黑色系');
assert.ok(families(.2,.4).includes('暗色'),'暗但有色相应打暗色');
assert.ok(families(.82,.1).includes('明亮'),'亮但不过白应打明亮');
// 饱和度档：低饱和 / 高饱和都要显式出现，不能都归成暖色/冷色。
assert.ok(families(.5,.10).includes('低饱和'),'低饱和要明确打出来');
assert.ok(families(.5,.80).includes('高饱和'),'高饱和要明确打出来');
assert.ok(!families(.5,.40).includes('低饱和')&&!families(.5,.40).includes('高饱和'),'中等饱和不该打低/高饱和');
// 灰色系：饱和度极低时按灰处理，而不是硬贴颜色。
assert.ok(families(.5,.05).includes('灰色系'),'无饱和度应打灰色系');
// 色系：饱和度够、色相集中才认。白/黑主题若有明确主色系（亮粉卡通、墨绿荷叶）
// 也要叠色系；只有看不出色相（灰色系）才不叠。
assert.ok(families(.5,.7,{colorFamily:'蓝色系'}).includes('蓝色系'),'明确色相应打色系');
assert.ok(families(.93,.3,{colorFamily:'蓝色系',hueStrength:.8}).includes('蓝色系'),'白色主题有明确主色系也该叠色系');
assert.ok(families(.1,.5,{colorFamily:'绿色系',hueStrength:.7}).includes('绿色系'),'黑色主题有明确主色系也该叠色系');
assert.ok(!families(.93,.3,{colorFamily:'蓝色系',hueStrength:.05}).includes('蓝色系'),'白底只有零星彩色不贴色系');
// 冷暖兜底：没有其它标签时至少给一个冷暖。
assert.equal(JSON.stringify(toneFamilies({light:.5,saturation:.3,hueStrength:0,warm:true})),'["暖色"]');
// 主分类与全部分类一致，且档位齐全。
assert.equal(themeToneCategory({light:.2,saturation:.7,colorFamily:'蓝色系',hueStrength:1.4}),'暗色');
assert.ok(themeToneCategories({light:.2,saturation:.7,colorFamily:'蓝色系',hueStrength:1.4}).includes('暗色'));
assert.ok(themeToneCategories({light:.2,saturation:.7,colorFamily:'蓝色系',hueStrength:1.4}).includes('高饱和'));
// 阈值常量本身要有序，方便以后调。
assert.ok(TONE.black<TONE.dark&&TONE.dark<TONE.bright&&TONE.bright<TONE.white,'明度阈值顺序');
assert.ok(TONE.gray<TONE.lowSat&&TONE.lowSat<TONE.hueMin&&TONE.hueMin<TONE.highSat,'饱和度阈值顺序');

// ==== 取色函数本体（这才是之前没测、导致改阈值也白搭的部分）====
// 旧算法「先平均色再算饱和度」会把一半纯红+一半纯青平均成灰，饱和塌成 0；
// 新算法逐像素统计，这两种颜色都高饱和，主色系必须判得出、不能是灰色系。
const redCyan=sampleToneFromPixels(imageData(...fill([255,0,0],50),...fill([0,200,200],50)));
assert.ok(redCyan.saturation>.6,`红青各半不该塌成灰饱和，实际 ${redCyan.saturation}`);
assert.ok(['红色系','青色系','蓝色系'].includes(redCyan.colorFamily),`红青各半应判红/青系，实际 ${redCyan.colorFamily}`);
const redCyanFamilies=toneFamilies(redCyan);
assert.ok(!redCyanFamilies.includes('灰色系'),'红青各半不能判成灰色系');
assert.ok(redCyanFamilies.includes('高饱和'),'红青各半应打高饱和');

// 单一纯色：色系、冷暖、饱和度都要对。
const pureRed=sampleToneFromPixels(imageData(...fill([220,30,30],64)));
assert.equal(pureRed.colorFamily,'红色系','纯红应判红色系');
assert.equal(pureRed.warm,true,'红色系应判暖色');
assert.ok(pureRed.saturation>.6,'纯红应高饱和');
const pureBlue=sampleToneFromPixels(imageData(...fill([30,60,220],64)));
assert.ok(['蓝色系','蓝紫系'].includes(pureBlue.colorFamily),`纯蓝应判蓝色系，实际 ${pureBlue.colorFamily}`);
assert.equal(pureBlue.warm,false,'蓝色系应判冷色');

// 色系 = 数量最多的颜色：红 70% + 蓝 30%，主色系必须是红而不是蓝/灰。
const redMajor=sampleToneFromPixels(imageData(...fill([220,30,30],70),...fill([30,60,220],30)));
assert.equal(redMajor.colorFamily,'红色系','占比最多的红应是主色系');

// 低饱和灰粉：整片接近灰，应判低饱和/灰色系，不能硬贴成粉/红。
const nearGray=sampleToneFromPixels(imageData(...fill([150,145,145],64)));
assert.ok(toneFamilies(nearGray).includes('低饱和'),'近灰应低饱和');
// 棕灰底主题：大面积低饱和棕 + 少量彩色主体，取色应落棕色系而非灰/红。
const brownBg=sampleToneFromPixels(imageData(...fill([96,80,72],80),...fill([240,220,190],20)));
assert.ok(brownBg.colorFamily==='棕色系',`棕灰底应判棕色系，实际 ${brownBg.colorFamily}`);
assert.ok(toneFamilies(brownBg).includes('棕色系'),'棕灰底分类应含棕色系');

// 白底 + 一小块红：亮度仍是白色系，不该被小块红色带成红色系。
const whiteWithRed=sampleToneFromPixels(imageData(...fill([250,250,248],90),...fill([220,30,30],10)));
assert.ok(whiteWithRed.light>=TONE.white,`白底应判亮，实际 ${whiteWithRed.light}`);
assert.ok(!toneFamilies(whiteWithRed).includes('红色系'),'白底主题不该被小块红色带成红色系');

// 全黑：黑色系，饱和度归零，不硬贴色系。
const pureBlack=sampleToneFromPixels(imageData(...fill([5,5,5],64)));
assert.ok(toneFamilies(pureBlack).includes('黑色系'),'全黑应判黑色系');
assert.equal(pureBlack.colorFamily,'','无彩色不该强行给出色系');

console.log('PASS: 取色逐像素统计正确（红青不塌灰、色系=数量最多、冷暖随主色系），分类阈值白/黑/明暗/低高饱和/色系都能区分。');
assert.equal(hueColorFamily(218,.7,.5),'蓝色系');
assert.ok(toneFamilies(sampleToneFromPixels(imageData(...fill([207,221,239],100)))).includes('蓝色系'));
assert.equal(sampleToneFromPixels([...imageData([22,88,170]),255,0,0,0,255,0,0,0]).colorFamily,'蓝色系');
assert.equal(sampleToneFromPixels([255,0,0,0]),null);
assert.ok(toneFamilies({light:.25,saturation:.2,colorFamily:'',hueStrength:0}).some(x=>x.endsWith('系')));
