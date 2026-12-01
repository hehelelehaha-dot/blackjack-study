# Blackjack 学习app

二十一点荷官课堂。静态 PWA，iPhone Safari 优先，GitHub Pages 从仓库根目录打开。学习记录只在使用者自己的浏览器里。

- `index.html`、`styles.css`、`app.js`、`sw.js`、`manifest.json`：应用本体。路径都是相对的。
- `data/videos.json`：视频清单。新视频放到 `videos/school/`，再按这个文件的字段加一条。
- `data/audio-lines.json`：所有会朗读的英文句子。正式声音是 `audio/<id>.mp3`。把 id 写进 `audio/index.json` 的 `ids` 才会去播文件；有逐词时间戳就再放 `audio/<id>.json`，并把 id 写进 `timings`。文件还没放进来时，点朗读会暂时用浏览器的 en-US 声音。
- `handouts/Blackjack_Training_Exact.pdf`：现行讲义。规则页按这一版排。学习记录只在使用者自己的浏览器里。
- `videos/school/`：课堂视频。服务工作线程不拦截、不缓存视频，也不碰带 Range 的请求，由浏览器直接向 GitHub Pages 拿 206 分段，iPhone 才能播放和拖动进度。

本地预览：`python3 -m http.server`，用手机或浏览器打开，不要用 `file://`。

## 发版本（每次都要）
- 三处版本号一起改：`meta.json` 的 `v`、`sw.js` 的 `V`、`app.js` 的 `BUILD`，以及 `index.html` 里 `app.js?v=` 和 `styles.css?v=`。
- 这样手机浏览器自己的 HTTP 缓存（GitHub Pages 允许 10 分钟）拿不到旧的 app.js；旧代码一旦发现服务器版本更新，会自动清缓存重开一次。
- 卡住时：打开 `…/blackjack-study/?reset=1` 或 `…/#/reset`，或 设置 → 「强制更新（修复播放）」。学习记录不会删。
