/**
 * YouTubeNicoCommentsDOM のスモークテスト (Node 上でスタブ環境を組んで実行する)。
 * 使い方: node tools/smoke.js [スクリプトへのパス] [laneMode: spread|sequential|top]
 * 検証内容:
 *  - オーバーレイの箱がプレイヤーへ付く
 *  - チャット取り込み → DOM要素生成 → WAAPI アニメーション登録 (右端→左端, 5秒) まで流れる
 *  - 絵文字が <img> として要素に入る
 *  - アニメーション終了で要素が取り除かれる
 *  - 混雑時はレーン不足で間引きが起きる (全件は流れない)
 */
'use strict';
const fs = require('fs');
const vm = require('vm');

const scriptPath = process.argv[2] || require('path').join(__dirname, '..', 'youtube-nico-comments-dom.user.js');
const laneMode = process.argv[3] || 'spread';
const source = fs.readFileSync(scriptPath, 'utf8');

let nowMillis = 1000;

class FakeAnimation {
    constructor(keyframes, options) {
        this.keyframes = keyframes;
        this.options = options;
        this.cancelled = false;
        this.onfinish = null;
    }
    cancel() { this.cancelled = true; }
}

class FakeElement {
    constructor(tagName) {
        this.nodeType = 1;
        this.tagName = (tagName || 'div').toUpperCase();
        this.children = [];
        this.childNodes = this.children;
        this.style = {};
        this.id = '';
        this.className = '';
        this.clientWidth = 0;
        this.clientHeight = 0;
        this.parentNode = null;
        this.lastAnimation = null;
        this._attributes = {};
    }
    appendChild(child) {
        if (child && child.tagName === '#DOCUMENT-FRAGMENT') {
            for (const fragmentChild of [...child.children]) {
                this.appendChild(fragmentChild);
            }
            return child;
        }
        this.children.push(child);
        child.parentNode = this;
        return child;
    }
    remove() {
        if (this.parentNode) {
            const index = this.parentNode.children.indexOf(this);
            if (index !== -1) this.parentNode.children.splice(index, 1);
            this.parentNode = null;
        }
    }
    addEventListener() {}
    removeEventListener() {}
    setAttribute(name, value) { this._attributes[name] = value; }
    getAttribute(name) { return this._attributes[name] !== undefined ? this._attributes[name] : null; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    getContext() {
        if (!this._ctx) {
            this._ctx = { font: '', measureText(text) { return { width: String(text).length * 10 }; } };
        }
        return this._ctx;
    }
    animate(keyframes, options) {
        this.lastAnimation = new FakeAnimation(keyframes, options);
        return this.lastAnimation;
    }
}

// プレイヤー要素 (1920x1080 表示を再現)
const playerElement = new FakeElement('div');
playerElement.clientWidth = 1920;
playerElement.clientHeight = 1080;

// チャット側: メッセージ一覧コンテナと、その中身を模した文書
const chatItemsContainer = new FakeElement('div');
const chatDocumentStub = {
    querySelector() { return chatItemsContainer; },
    querySelectorAll() { return []; },
};
const chatFrameElement = { contentDocument: chatDocumentStub };

const documentEventHandlers = {};
const documentStub = {
    hidden: false,
    createElement(tag) { return new FakeElement(tag); },
    createTextNode(text) { return { nodeType: 3, nodeValue: text, textContent: text }; },
    createDocumentFragment() { return new FakeElement('#document-fragment'); },
    querySelector(selector) {
        if (selector === '#movie_player') return playerElement;
        if (selector === '#chatframe') return chatFrameElement;
        return null;
    },
    querySelectorAll() { return []; },
    addEventListener(type, handler) { (documentEventHandlers[type] = documentEventHandlers[type] || []).push(handler); },
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
};

const intervalCallbacks = [];
const clearedIntervalIds = [];
const mutationObservers = [];
const resizeObservers = [];

class FakeMutationObserver {
    constructor(callback) { this.callback = callback; this.disconnected = false; mutationObservers.push(this); }
    observe(target) { this.target = target; }
    disconnect() { this.disconnected = true; }
}

const sandbox = {
    console,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    performance: { now: () => nowMillis },
    document: documentStub,
    MutationObserver: FakeMutationObserver,
    ResizeObserver: class { constructor(cb) { this.cb = cb; resizeObservers.push(this); } observe() {} disconnect() {} },
    localStorage: { _data: {}, getItem(k) { return this._data[k] || null; }, setItem(k, v) { this._data[k] = v; }, removeItem(k) { delete this._data[k]; } },
    GM_getValue: () => JSON.stringify({ laneMode }),
    GM_setValue: () => {},
    GM_registerMenuCommand: () => {},
    setInterval: (cb) => { intervalCallbacks.push(cb); return intervalCallbacks.length; },
    clearInterval: (id) => { clearedIntervalIds.push(id); },
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: (cb) => { cb(0); return 1; },
    devicePixelRatio: 1,
    addEventListener: () => {},
    location: { href: 'https://www.youtube.com/watch?v=test', pathname: '/watch' },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(source, sandbox);

// オーバーレイの箱がプレイヤーへ付いたか
const overlayContainer = playerElement.children.find((c) => c.id === 'nico-dom-comment-overlay');
if (!overlayContainer) throw new Error('オーバーレイの箱がプレイヤーに付いていない');
console.log('オーバーレイ接続: OK');

// チャットメッセージ要素のスタブ (テキスト + 絵文字画像を含む本文)
function createMessageElement(id, text, emojiAlt) {
    const element = new FakeElement('yt-live-chat-text-message-renderer');
    element.id = id;
    element._attributes.id = id;
    const childNodes = [{ nodeType: 3, nodeValue: text, textContent: text }];
    if (emojiAlt) {
        const emojiElement = new FakeElement('img');
        emojiElement._attributes.src = 'https://example.invalid/emoji.png';
        emojiElement._attributes.alt = emojiAlt;
        emojiElement.childNodes = [];
        childNodes.push(emojiElement);
    }
    const messageElement = { nodeType: 1, tagName: 'SPAN', childNodes };
    element.querySelector = (selector) => (selector === '#message' ? messageElement : null);
    return element;
}

const chatObserver = mutationObservers[mutationObservers.length - 1];
if (!chatObserver) throw new Error('チャット監視が始まっていない');

// 監視直後のバースト無視 (1200ms) を過ぎてから流し込む
nowMillis = 5000;
chatObserver.callback([{ addedNodes: [createMessageElement('m1', 'テストコメント1', ':すごい:')] }]);

if (overlayContainer.children.length !== 1) {
    throw new Error(`コメント要素が1件生成されるはずが ${overlayContainer.children.length} 件`);
}
const commentElement = overlayContainer.children[0];
if (commentElement.className !== 'nico-dom-flow-comment') throw new Error('コメント要素のクラスが違う');
const topPixels = parseFloat(commentElement.style.top);
console.log(`先頭コメントの top = ${topPixels}px`);
if (!(topPixels > 0)) throw new Error('上端マージンが効いていない (top が 0 以下)');

// 中身: テキストノードと絵文字 <img> が入っているか
const hasText = commentElement.children.some((c) => c.nodeType === 3 && String(c.nodeValue).includes('テストコメント1'));
const hasEmojiImage = commentElement.children.some((c) => c.tagName === 'IMG');
if (!hasText) throw new Error('テキストが要素に入っていない');
if (!hasEmojiImage) throw new Error('絵文字が <img> として入っていない');
console.log('中身 (テキスト+絵文字img): OK');

// 既定フォント (Meiryo) が要素の font 指定に入っているか
if (!String(commentElement.style.font).includes('"Meiryo"')) {
    throw new Error(`既定フォントが Meiryo になっていない: ${commentElement.style.font}`);
}
console.log(`フォント指定: ${commentElement.style.font}`);

// アニメーション: 右端 (1920px) から左へ、5秒、linear
const animation = commentElement.lastAnimation;
if (!animation) throw new Error('WAAPI アニメーションが登録されていない');
console.log(`アニメーション: ${animation.keyframes[0].transform} → ${animation.keyframes[1].transform}, ${animation.options.duration}ms`);
if (!animation.keyframes[0].transform.includes('1920px')) throw new Error('開始位置が画面右端ではない');
if (animation.options.duration !== 5000) throw new Error('アニメーション時間が 5000ms ではない');
if (animation.options.easing !== 'linear') throw new Error('easing が linear ではない');

// アニメーション終了で要素が消えるか
animation.onfinish();
if (overlayContainer.children.length !== 0) throw new Error('終了したコメント要素が残っている');
console.log('アニメーション終了での要素除去: OK');

// レーン配置モード: 間隔を空けた2件目は、sequential だけ一つ下のレーンへ進む
nowMillis = 9000;
chatObserver.callback([{ addedNodes: [createMessageElement('m1b', '間隔の後のコメント')] }]);
if (overlayContainer.children.length !== 1) throw new Error('間隔の後のコメントが流れていない');
const secondCommentTopPixels = parseFloat(overlayContainer.children[0].style.top);
if (laneMode === 'sequential') {
    if (!(secondCommentTopPixels > topPixels)) {
        throw new Error(`sequential で一つ下のレーンへ進んでいない: ${secondCommentTopPixels}`);
    }
} else if (secondCommentTopPixels !== topPixels) {
    throw new Error(`${laneMode} で一番上のレーンへ戻っていない: ${secondCommentTopPixels}`);
}
overlayContainer.children[0].lastAnimation.onfinish();
console.log(`レーン配置モード (${laneMode}): OK`);

// 混雑時の間引き: 長文を一度に大量投入すると、レーン不足で全件は流れないはず
nowMillis = 20000;
const burstNodes = [];
for (let i = 0; i < 40; i++) {
    burstNodes.push(createMessageElement('burst' + i, 'あ'.repeat(60)));
}
chatObserver.callback([{ addedNodes: burstNodes }]);
console.log(`バースト40件投入 → 表示 ${overlayContainer.children.length} 件 (残りは間引き)`);
if (overlayContainer.children.length === 0) throw new Error('バースト時に1件も流れていない');
if (overlayContainer.children.length >= 40) throw new Error('間引きが起きていない (全件流れてしまっている)');

// レーン配置: spread/top は上から順に使い、sequential は続きから進んで上へ回る
const burstTopPixels = overlayContainer.children.map((child) => parseFloat(child.style.top));
if (laneMode === 'sequential') {
    const uniqueTopPixels = new Set(burstTopPixels);
    const hasWrapToTop = burstTopPixels.some((value, index) => index > 0 && value < burstTopPixels[index - 1]);
    if (uniqueTopPixels.size !== burstTopPixels.length || !(burstTopPixels[0] > topPixels) || !hasWrapToTop) {
        throw new Error(`sequential で続きのレーンから進んで上へ回っていない: ${JSON.stringify(burstTopPixels)}`);
    }
} else {
    for (let index = 1; index < burstTopPixels.length; index++) {
        if (!(burstTopPixels[index] > burstTopPixels[index - 1])) {
            throw new Error(`${laneMode} で上から順にレーンを使っていない: ${JSON.stringify(burstTopPixels)}`);
        }
    }
}
nowMillis = 24000;
chatObserver.callback([{ addedNodes: [createMessageElement('after-gap', '間隔の後のコメント')] }]);
const afterGapComment = overlayContainer.children[overlayContainer.children.length - 1];
if (!afterGapComment || parseFloat(afterGapComment.style.top) !== burstTopPixels[0]) {
    throw new Error(`間隔の後のレーンが想定と違う: ${afterGapComment && afterGapComment.style.top}`);
}
console.log(`レーン配置 (${laneMode} のバーストと間隔後): OK`);

// 設定パネル: Alt+Shift+N で開き、スライダー横に現在値が表示されるか
for (const handler of documentEventHandlers['keydown'] || []) {
    handler({ altKey: true, shiftKey: true, code: 'KeyN' });
}
const settingsPanel = documentStub.body.children.find((c) => c.id === 'nico-dom-comment-settings-panel');
if (!settingsPanel) throw new Error('設定パネルが作られていない');
if (settingsPanel.style.display !== 'block') throw new Error('設定パネルが表示状態になっていない');
const allTextContents = [];
(function collectTexts(element) {
    if (typeof element.textContent === 'string' && element.textContent) allTextContents.push(element.textContent);
    for (const child of element.children || []) collectTexts(child);
})(settingsPanel);
for (const expectedValueText of ['36px', '0.90', '5.0秒', '60件', '94%']) {
    if (!allTextContents.includes(expectedValueText)) {
        throw new Error(`設定値の表示に ${expectedValueText} が無い: ${JSON.stringify(allTextContents)}`);
    }
}
// フォント名のテキスト入力 (初期値 Meiryo) があるか
let fontNameInputFound = false;
(function searchFontInput(element) {
    if (element.tagName === 'INPUT' && element.type === 'text' && element.value === 'Meiryo') fontNameInputFound = true;
    for (const child of element.children || []) searchFontInput(child);
})(settingsPanel);
if (!fontNameInputFound) throw new Error('フォント名の入力欄 (初期値 Meiryo) が無い');
console.log('フォント名の入力欄: OK');
console.log(`設定パネルの値表示: OK (${['36px', '0.90', '5.0秒', '60件', '94%'].join(' / ')})`);

// フォント固定の確認: プレイヤー高さを2倍 (1080→2160) にしても文字サイズが変わらないこと
// 絵文字は1文字=フォントサイズpx四方で概算されるので、アニメーション終端位置で判定できる
// 固定なら -116px (テキスト80 + 絵文字36)、旧仕様の比例だと -152px (テキスト80 + 絵文字72) になる
playerElement.clientHeight = 2160;
for (const observer of resizeObservers) observer.cb();
nowMillis = 40000;
chatObserver.callback([{ addedNodes: [createMessageElement('m2', 'テストコメント1', ':すごい:')] }]);
const resizedComment = overlayContainer.children[overlayContainer.children.length - 1];
if (!resizedComment || !resizedComment.lastAnimation) throw new Error('リサイズ後にコメントが流れていない');
const endTransform = resizedComment.lastAnimation.keyframes[1].transform;
console.log(`高さ2160でのアニメーション終端: ${endTransform} (フォント36px固定なら -116px)`);
if (!endTransform.includes('-116px')) throw new Error('フォントサイズが表示サイズに連動してしまっている');

// SPA遷移での開始/停止: watch を離れたら定期チェックが止まり、戻ったら再開すること
sandbox.location.pathname = '/';
for (const handler of documentEventHandlers['yt-navigate-finish'] || []) handler();
if (!clearedIntervalIds.includes(1)) throw new Error('watch を離れても定期チェック (interval id=1) が止まっていない');
if (!chatObserver.disconnected) throw new Error('watch を離れてもチャット監視が外れていない');
if (overlayContainer.children.length !== 0) throw new Error('watch を離れてもコメントが消えていない');
console.log('watch離脱での停止: OK (タイマー停止・監視解除・コメント消去)');

const overlayCountBeforeReturn = playerElement.children.filter((c) => c.id === 'nico-dom-comment-overlay').length;
sandbox.location.pathname = '/watch';
for (const handler of documentEventHandlers['yt-navigate-finish'] || []) handler();
const overlayCountAfterReturn = playerElement.children.filter((c) => c.id === 'nico-dom-comment-overlay').length;
if (overlayCountAfterReturn !== overlayCountBeforeReturn + 1) throw new Error('watch に戻ってもオーバーレイが再接続されていない');
console.log('watch復帰での再開: OK');

console.log('FLOW TEST OK: 取り込み→DOM生成→WAAPI登録→終了除去→間引き→設定パネルの値表示→フォント固定→SPA開始/停止まで正常');
