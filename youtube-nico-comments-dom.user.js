// ==UserScript==
// @name         YouTube Live ニコニコ風コメント (DOM版)
// @namespace    masa.youtube.nico-comments-dom
// @version      1.0.11
// @description  YouTubeライブのチャットをニコニコ動画風に動画上へ流します。DOM要素+Web Animations APIでコンポジタスレッドに移動を任せ、ページが重くても滑らかに流れる設計です。
// @author       masamasa1029
// @match        https://www.youtube.com/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @license      MIT
// @updateURL    https://raw.githubusercontent.com/masamasa1029/YouTubeNicoCommentsDOM/main/youtube-nico-comments-dom.user.js
// @downloadURL  https://raw.githubusercontent.com/masamasa1029/YouTubeNicoCommentsDOM/main/youtube-nico-comments-dom.user.js
// @noframes
// ==/UserScript==

/*
 * ============================================================
 *  用語ガイド (ファイル冒頭に置く約束の用語集)
 * ============================================================
 *  レーン (lane)        : コメントが流れる横1列分の通り道。上から何列目かで管理する
 *  スポーン (spawn)     : 新しいコメントを画面に出現させること
 *  WAAPI                : Web Animations API。要素の animate() でアニメーションを
 *                         ブラウザに登録する仕組み
 *  コンポジタスレッド   : ブラウザの合成専門スレッド。transform のアニメーションは
 *                         ここが進めるため、メインスレッドが忙しくても止まらない
 *  負荷シェディング     : 混雑しすぎたときにコメントを間引いて (表示せず捨てて)
 *                         全体の負荷を守る考え方
 *  パーツ (parts)       : コメント本文を「テキスト片」と「絵文字画像」に分解した列
 *
 * ============================================================
 *  Canvas 版 (YouTubeNicoComments) との違い = このスクリプトの存在理由
 * ============================================================
 *  Canvas 版はメインスレッドが requestAnimationFrame で毎フレーム描き直す方式。
 *  YouTube の視聴ページは動画再生などでメインスレッドのフレームを頻繁に奪うため、
 *  描画自体が 0.03ms と軽くても、呼ばれる頻度が落ちてカクついて見えた (実測で確認)。
 *
 *  この DOM 版は、コメント1件ごとに DOM 要素を作り、移動を WAAPI の
 *  transform アニメーションとしてブラウザに登録する。transform のアニメーションは
 *  コンポジタスレッドが進めるので、一度登録してしまえばメインスレッドが
 *  どれだけ忙しくても、コメントは画面のリフレッシュに合わせて流れ続ける。
 *  (Chrome 拡張「Flow Chat for YouTube Live」が同じ方式で滑らかなのを確認して採用)
 *
 *  代償として、同時表示数が多いと要素とレイヤーが増えて別の重さが出る。
 *  そこで上限管理とレーン管理は Canvas 版から引き継ぎ、
 *  間引きで全体を守る (レーンが埋まったときは、設定で「重ねて流す」も選べる)。
 *
 *  注意: Canvas 版と同時に入れると二重に流れるので、使うのはどちらか片方だけにすること。
 *
 * ============================================================
 *  @match がサイト全体 (youtube.com/*) なのは SPA 対策
 * ============================================================
 *  スクリプトが注入されるかどうかは「文書を読み込んだ瞬間の URL」で決まる。
 *  YouTube は SPA なので、トップページを開いてから配信へ画面遷移しても
 *  スクリプトは再注入されず、リロードしないと有効にならなかった。
 *  そのため全体に注入しておき、プレイヤーとチャットの出現は定期チェック
 *  (約1.5秒間隔) 側で拾う。定期チェックは watch ページに居る間だけ回し、
 *  それ以外のページでは SPA 遷移の検知 (yt-navigate-finish 等) で
 *  開始/停止を切り替えるので、タイマー自体が止まっている。
 */

(function () {
    'use strict';

    /* ========================================================
     *  定数
     * ======================================================== */

    // 設定の保存先キー (Canvas 版とは別キーにして、設定が混ざらないようにする)
    const SETTINGS_STORAGE_KEY = 'youtubeNicoCommentsDom.settings.v1';

    // コメント本文の最大文字数。これより長いものは切り詰める (幅測定と表示の上限を保証するため)
    const MAX_MESSAGE_LENGTH = 120;

    // テキスト幅キャッシュの上限件数。超えたら丸ごと空にして肥大化を防ぐ
    const MAX_TEXT_WIDTH_CACHE_ENTRIES = 400;

    // 重複判定のために覚えておくメッセージIDの上限件数
    const MAX_REMEMBERED_MESSAGE_IDS = 300;

    // チャット監視を付けた直後に届く「過去ログの一斉追加」を無視する時間 (ミリ秒)
    const INITIAL_BURST_IGNORE_MILLIS = 1200;

    // MutationObserver の1回のコールバックで処理するメッセージの上限 (バースト時の上限保証)
    const MAX_MESSAGES_PER_MUTATION_BATCH = 30;

    // オーバーレイ (コメント要素を入れる箱) につける要素ID
    const OVERLAY_CONTAINER_ELEMENT_ID = 'nico-dom-comment-overlay';

    // 設定パネルにつける要素ID
    const SETTINGS_PANEL_ELEMENT_ID = 'nico-dom-comment-settings-panel';

    // コメント要素につけるクラス名 (スタイルの目印と、掃除の検索用)
    const FLOW_COMMENT_CLASS_NAME = 'nico-dom-flow-comment';

    /* ========================================================
     *  設定 (初期値と読み書き)
     * ======================================================== */

    // 設定の初期値。意味は設定パネルのラベルと対応している
    const DEFAULT_SETTINGS = {
        isEnabled: true,            // コメント表示のON/OFF
        fontFamilyName: 'Meiryo',   // フォント名 (Twitch/Kick 版と既定を揃えた。設定で変更可能)
        baseFontSizePixels: 36,     // 文字サイズ (px)。動画の表示サイズが変わっても連動せず、この値で固定
        opacity: 0.9,               // 透過度 (0.1〜1.0、1で不透明)
        flowDurationSeconds: 5.0,   // 画面を横切るのにかかる秒数 (小さいほど速い)
        maxCommentsOnScreen: 60,    // 同時に表示するコメントの上限
        laneMode: 'spread',         // レーン配置モード ('spread' = 均等にばらける / 'sequential' = 上から順番 / 'top' = 上から優先)
        overflowMode: 'drop',       // レーンが埋まっているとき ('drop' = 捨てる / 'overlap' = 重ねて流す / 'wait' = 空くまで待つ)
        overflowGraceSeconds: 2,    // 'drop' / 'overlap' で、処分する前に空きを待つ猶予 (秒)
        displayAreaRatio: 0.94,     // コメントを流す縦の範囲 (画面高さに対する割合)。下端は再生操作バーに被らない程度だけ空ける
        shouldShowOutline: true,    // 文字の縁取り (text-shadow で表現)
        shouldShowAuthorName: false,// 投稿者名を先頭に付けるか
        blockedWordsText: '',       // NGワード (1行に1つ)
    };

    /**
     * 数値設定を「最小〜最大」の範囲内に収めて返す。
     * @param {number} value - 対象の値
     * @param {number} minimumValue - 最小値
     * @param {number} maximumValue - 最大値
     * @param {number} fallbackValue - 数値でなかった場合の代替値
     * @returns {number} 範囲内に収めた値
     */
    function clampNumberSetting(value, minimumValue, maximumValue, fallbackValue) {
        const numericValue = Number(value);
        if (!Number.isFinite(numericValue)) {
            return fallbackValue;
        }
        return Math.min(maximumValue, Math.max(minimumValue, numericValue));
    }

    /**
     * フォント名の設定値を検証する。文字列でなければ既定値、空や長すぎるものも既定値に戻す。
     * @param {*} rawValue - 保存されていた値 (何が入っているか保証がない前提)
     * @returns {string} 検証済みのフォント名
     */
    function sanitizeFontFamilyName(rawValue) {
        if (typeof rawValue !== 'string') {
            return DEFAULT_SETTINGS.fontFamilyName;
        }
        const trimmedValue = rawValue.trim();
        if (trimmedValue.length === 0 || trimmedValue.length > 100) {
            return DEFAULT_SETTINGS.fontFamilyName;
        }
        return trimmedValue;
    }

    /**
     * 読み込んだ設定オブジェクトを検証し、安全な値だけを残して返す。
     * @param {object} rawSettings - 保存されていた設定 (何が入っているか保証がない前提)
     * @returns {object} 検証済みの設定
     */
    function sanitizeSettings(rawSettings) {
        const sourceSettings = (rawSettings && typeof rawSettings === 'object') ? rawSettings : {};
        return {
            isEnabled: sourceSettings.isEnabled !== false,
            fontFamilyName: sanitizeFontFamilyName(sourceSettings.fontFamilyName),
            baseFontSizePixels: clampNumberSetting(sourceSettings.baseFontSizePixels, 12, 96, DEFAULT_SETTINGS.baseFontSizePixels),
            opacity: clampNumberSetting(sourceSettings.opacity, 0.1, 1.0, DEFAULT_SETTINGS.opacity),
            flowDurationSeconds: clampNumberSetting(sourceSettings.flowDurationSeconds, 2, 15, DEFAULT_SETTINGS.flowDurationSeconds),
            maxCommentsOnScreen: Math.round(clampNumberSetting(sourceSettings.maxCommentsOnScreen, 5, 200, DEFAULT_SETTINGS.maxCommentsOnScreen)),
            laneMode: (sourceSettings.laneMode === 'sequential' || sourceSettings.laneMode === 'top')
                ? sourceSettings.laneMode : 'spread',
            overflowMode: (sourceSettings.overflowMode === 'overlap' || sourceSettings.overflowMode === 'wait')
                ? sourceSettings.overflowMode : 'drop',
            overflowGraceSeconds: clampNumberSetting(sourceSettings.overflowGraceSeconds, 0, 5, DEFAULT_SETTINGS.overflowGraceSeconds),
            displayAreaRatio: clampNumberSetting(sourceSettings.displayAreaRatio, 0.3, 1.0, DEFAULT_SETTINGS.displayAreaRatio),
            shouldShowOutline: sourceSettings.shouldShowOutline !== false,
            shouldShowAuthorName: sourceSettings.shouldShowAuthorName === true,
            blockedWordsText: typeof sourceSettings.blockedWordsText === 'string' ? sourceSettings.blockedWordsText : '',
        };
    }

    /**
     * 保存済み設定を読み込む。Tampermonkey の保存領域を優先し、無ければ localStorage を見る。
     * @returns {object} 検証済みの設定
     */
    function loadSettings() {
        try {
            if (typeof GM_getValue === 'function') {
                const storedValue = GM_getValue(SETTINGS_STORAGE_KEY, null);
                if (storedValue) {
                    return sanitizeSettings(typeof storedValue === 'string' ? JSON.parse(storedValue) : storedValue);
                }
            }
        } catch (storageError) {
            // 読み込み失敗時は初期値で動く (落とさない)
        }
        try {
            const storedText = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
            if (storedText) {
                return sanitizeSettings(JSON.parse(storedText));
            }
        } catch (storageError) {
            // 同上
        }
        return sanitizeSettings(null);
    }

    // 設定保存のデバウンス用タイマー (連続変更で保存が連打されないようにする)
    let settingsSaveTimerId = null;

    /** 現在の設定を保存する (250ms デバウンス付き)。 */
    function saveSettings() {
        if (settingsSaveTimerId !== null) {
            window.clearTimeout(settingsSaveTimerId);
        }
        settingsSaveTimerId = window.setTimeout(() => {
            settingsSaveTimerId = null;
            try {
                const serializedSettings = JSON.stringify(currentSettings);
                if (typeof GM_setValue === 'function') {
                    GM_setValue(SETTINGS_STORAGE_KEY, serializedSettings);
                } else {
                    window.localStorage.setItem(SETTINGS_STORAGE_KEY, serializedSettings);
                }
            } catch (storageError) {
                // 保存できなくても動作は続ける
            }
        }, 250);
    }

    // 現在有効な設定
    let currentSettings = loadSettings();

    /**
     * NGワードのリストを返す (設定テキストを1行1ワードに分解し、空行を除く)。
     * @returns {string[]} NGワードの配列
     */
    function getBlockedWordList() {
        return currentSettings.blockedWordsText
            .split('\n')
            .map((word) => word.trim())
            .filter((word) => word.length > 0);
    }

    /* ========================================================
     *  画面ジオメトリとレーン
     * ======================================================== */

    // 接続中のプレイヤー要素 (#movie_player)
    let attachedPlayerElement = null;

    // オーバーレイの箱要素 (この中にコメント要素が流れる)
    let overlayContainerElement = null;

    // プレイヤーの表示サイズ (CSSピクセル)
    let viewportWidthPixels = 0;
    let viewportHeightPixels = 0;

    // 現在の実効フォントサイズ (設定値をそのまま使う。表示サイズには連動しない)
    let effectiveFontSizePixels = 28;

    // 1行分の高さ (フォントサイズ × 1.3)。レーン再構築時に表示エリアへ均等に広げ直す
    let laneHeightPixels = 36;

    // 最上段のレーンと動画の上端との間のマージン (CSSピクセル)
    let displayAreaTopMarginPixels = 10;

    // レーンの状態一覧。各レーンは「直前に流したコメントの記録」だけを覚える
    let laneStates = [];

    // 'sequential' (上から順番) で次に試すレーン
    let sequentialNextLaneIndex = 0;

    // 表示中のコメント記録の一覧
    // 記録: { element, animation, laneIndex, startTimeMillis, durationMillis,
    //         speedPixelsPerMillis, textWidthPixels }
    const activeCommentRecords = [];

    // 混雑で表示しきれず捨てたコメントの累計 (設定パネルの統計表示用)
    let droppedCommentCount = 0;

    // 「空くまで待つ」と猶予つきの「捨てる／重ねて流す」の待ち行列。
    // 要素は { messageParts, fillColorValue, isPaidComment, queuedAtMillis }。
    const pendingSpawnQueue = [];
    // 待ち行列の上限。超えた分は古いものから捨てる。
    const PENDING_SPAWN_LIMIT = 80;

    /**
     * フォント指定文字列を作る (幅測定用と DOM 要素の font 指定で共用)。
     * フォント名は設定で変えられる単一名で、後ろに sans-serif を保険として付ける
     * (Twitch 版と同じ流儀)。名前に引用符やバックスラッシュが含まれても
     * 指定文字列が壊れないようエスケープする。
     * @returns {string} フォント指定
     */
    function buildFontSpec() {
        const escapedFontFamilyName = currentSettings.fontFamilyName.replace(/["\\]/g, '\\$&');
        return `bold ${effectiveFontSizePixels}px "${escapedFontFamilyName}", sans-serif`;
    }

    /**
     * 現在の設定とプレイヤーサイズから、実効フォントサイズと行の高さを再計算する。
     */
    function recalculateFontMetrics() {
        // 文字サイズはプレイヤーの表示サイズに連動させず、設定値をそのまま使う
        // (全画面にしても文字が巨大化せず、小窓でも同じ大きさで読めるようにするため)
        effectiveFontSizePixels = Math.max(10, Math.round(currentSettings.baseFontSizePixels));
        laneHeightPixels = Math.ceil(effectiveFontSizePixels * 1.3);
        // 上端マージンはフォントサイズの約0.35倍、最低でも 8px は空ける
        displayAreaTopMarginPixels = Math.max(8, Math.round(effectiveFontSizePixels * 0.35));
    }

    /**
     * レーン一覧を作り直す。表示エリアの高さ ÷ 行の高さ がレーン数になる。
     * 表示中のコメントがいるレーンは「直前コメントあり」として引き継ぎ、
     * 作り直し直後に新しいコメントが重なるのを防ぐ。
     */
    function rebuildLaneStates() {
        const displayAreaHeightPixels = Math.max(
            laneHeightPixels,
            Math.floor(viewportHeightPixels * currentSettings.displayAreaRatio) - displayAreaTopMarginPixels
        );
        const laneCount = Math.max(1, Math.floor(displayAreaHeightPixels / laneHeightPixels));
        // レーン間隔を表示エリア全体へ均等に広げて割り直す (下端の余りを消す)
        laneHeightPixels = displayAreaHeightPixels / laneCount;
        laneStates = [];
        for (let laneIndex = 0; laneIndex < laneCount; laneIndex++) {
            laneStates.push({ lastSpawnedRecord: null });
        }
        for (const activeRecord of activeCommentRecords) {
            if (activeRecord.laneIndex >= laneStates.length) {
                continue;
            }
            const laneState = laneStates[activeRecord.laneIndex];
            if (!laneState.lastSpawnedRecord || activeRecord.startTimeMillis > laneState.lastSpawnedRecord.startTimeMillis) {
                laneState.lastSpawnedRecord = activeRecord;
            }
        }
    }

    /**
     * レーンの縦位置 (上端からのpx) を返す。
     * @param {number} laneIndex - レーン番号
     * @returns {number} そのレーンの上端Y座標
     */
    function getLaneTopPixels(laneIndex) {
        return displayAreaTopMarginPixels + laneIndex * laneHeightPixels;
    }

    /* ========================================================
     *  テキスト幅の測定 (レーン判定とアニメーション距離に使う)
     * ======================================================== */

    // 幅測定専用の Canvas 2D コンテキスト (画面には出さない)。
    // DOM 要素の実測 (offsetWidth) はレイアウト計算を強制して重いので、
    // フォントの字形幅で近似する。絵文字画像は1文字 = フォントサイズpx四方として概算する
    let textMeasureContext = null;

    // テキスト幅の測定結果キャッシュ (キー: 文字列、値: CSSピクセル幅)
    const textWidthCache = new Map();

    /**
     * テキストの表示幅を測る (キャッシュ付き)。
     * @param {string} text - 測る文字列
     * @returns {number} CSSピクセル単位の幅
     */
    function measureTextWidthCached(text) {
        if (textWidthCache.has(text)) {
            return textWidthCache.get(text);
        }
        if (!textMeasureContext) {
            const measureCanvas = document.createElement('canvas');
            textMeasureContext = measureCanvas.getContext('2d');
        }
        textMeasureContext.font = buildFontSpec();
        const measuredWidth = textMeasureContext.measureText(text).width;
        if (textWidthCache.size >= MAX_TEXT_WIDTH_CACHE_ENTRIES) {
            textWidthCache.clear();
        }
        textWidthCache.set(text, measuredWidth);
        return measuredWidth;
    }

    /**
     * パーツ列全体の表示幅を概算する。
     * @param {Array<object>} messageParts - テキスト片と絵文字の列
     * @returns {number} CSSピクセル単位の幅
     */
    function measureMessagePartsWidth(messageParts) {
        let totalWidthPixels = 0;
        for (const part of messageParts) {
            if (part.type === 'text') {
                totalWidthPixels += measureTextWidthCached(part.text);
            } else if (part.type === 'emoji') {
                // 絵文字画像は高さをフォントサイズに合わせるので、幅もほぼ同寸とみなす
                totalWidthPixels += effectiveFontSizePixels;
            }
        }
        return totalWidthPixels;
    }

    /* ========================================================
     *  オーバーレイの接続とリサイズ
     * ======================================================== */

    /**
     * オーバーレイの箱をプレイヤーへ接続する。既に付いていれば何もしない。
     * @returns {boolean} 接続済みなら true
     */
    function ensureOverlayContainerAttached() {
        const playerElement = document.querySelector('#movie_player');
        if (!playerElement) {
            return false;
        }
        if (overlayContainerElement && attachedPlayerElement === playerElement
            && overlayContainerElement.parentNode === playerElement) {
            return true;
        }
        // プレイヤーが差し替わっていたら、表示中のコメントごと作り直す
        clearAllActiveComments();
        if (overlayContainerElement) {
            overlayContainerElement.remove();
        }
        overlayContainerElement = document.createElement('div');
        overlayContainerElement.id = OVERLAY_CONTAINER_ELEMENT_ID;
        overlayContainerElement.style.position = 'absolute';
        overlayContainerElement.style.left = '0';
        overlayContainerElement.style.top = '0';
        overlayContainerElement.style.width = '100%';
        overlayContainerElement.style.height = '100%';
        overlayContainerElement.style.overflow = 'hidden';
        overlayContainerElement.style.pointerEvents = 'none';
        overlayContainerElement.style.zIndex = '25';
        overlayContainerElement.style.opacity = String(currentSettings.opacity);
        playerElement.appendChild(overlayContainerElement);
        attachedPlayerElement = playerElement;
        applyPlayerSize();
        return true;
    }

    /** プレイヤーの現在サイズを取り込み、フォントとレーンを再計算する。 */
    function applyPlayerSize() {
        if (!attachedPlayerElement) {
            return;
        }
        viewportWidthPixels = attachedPlayerElement.clientWidth;
        viewportHeightPixels = attachedPlayerElement.clientHeight;
        recalculateFontMetrics();
        rebuildLaneStates();
    }

    // リサイズ処理の間引き用フラグ
    let isResizeHandlingScheduled = false;

    /** プレイヤーのリサイズを検知したときの処理 (requestAnimationFrame で間引く)。 */
    function handlePlayerResize() {
        if (isResizeHandlingScheduled) {
            return;
        }
        isResizeHandlingScheduled = true;
        window.requestAnimationFrame(() => {
            isResizeHandlingScheduled = false;
            if (!attachedPlayerElement) {
                return;
            }
            const previousWidthPixels = viewportWidthPixels;
            applyPlayerSize();
            relayoutActiveComments(previousWidthPixels);
        });
    }

    /**
     * サイズ変更に合わせて、表示中コメントのアニメーションを作り直す。
     * 各コメントは「通り道の何割まで進んだか」を保ったまま、新しい画面幅での
     * 残り距離と残り時間でアニメーションを張り直す (消えたり飛んだりしない)。
     * @param {number} previousWidthPixels - 変更前の画面幅
     */
    function relayoutActiveComments(previousWidthPixels) {
        const currentTimeMillis = performance.now();
        for (const record of [...activeCommentRecords]) {
            // レーン数が減って居場所が無くなったコメントだけは消す (無理に詰めると重なる)
            if (record.laneIndex >= laneStates.length) {
                removeCommentRecord(record);
                continue;
            }
            record.element.style.top = `${getLaneTopPixels(record.laneIndex)}px`;
            if (previousWidthPixels <= 0 || previousWidthPixels === viewportWidthPixels) {
                continue;
            }
            const fullDurationMillis = currentSettings.flowDurationSeconds * 1000;
            const elapsedMillis = currentTimeMillis - record.startTimeMillis;
            const progressRatio = Math.min(1, Math.max(0, elapsedMillis / fullDurationMillis));
            const newPathLengthPixels = viewportWidthPixels + record.textWidthPixels;
            const newSpeedPixelsPerMillis = newPathLengthPixels / fullDurationMillis;
            const currentHeadPositionX = viewportWidthPixels - progressRatio * newPathLengthPixels;
            const remainingDurationMillis = Math.max(1, (1 - progressRatio) * fullDurationMillis);
            startFlowAnimation(record, currentHeadPositionX, remainingDurationMillis);
            // レーン判定が使う時刻・速度も新しい幾何に合わせておく
            record.startTimeMillis = currentTimeMillis - progressRatio * fullDurationMillis;
            record.durationMillis = fullDurationMillis;
            record.speedPixelsPerMillis = newSpeedPixelsPerMillis;
        }
    }

    /* ========================================================
     *  コメントのスポーンとアニメーション
     * ======================================================== */

    /**
     * そのレーンに新しいコメントを置けるか判定する。
     * 条件: 直前コメントの尻尾が画面内に入り切って間隔が空いていること、
     *       かつ自分が速くても直前コメントが流れ切る前に追いつかないこと。
     * @param {object} laneState - 判定するレーンの状態
     * @param {number} newSpeedPixelsPerMillis - 新コメントの速度
     * @param {number} currentTimeMillis - 現在時刻
     * @returns {boolean} 置けるなら true
     */
    function canPlaceCommentOnLane(laneState, newSpeedPixelsPerMillis, currentTimeMillis) {
        const previousRecord = laneState.lastSpawnedRecord;
        if (!previousRecord) {
            return true;
        }
        const previousElapsedMillis = currentTimeMillis - previousRecord.startTimeMillis;
        if (previousElapsedMillis >= previousRecord.durationMillis) {
            return true; // 直前は既に流れ切っている
        }
        const previousHeadPositionX = viewportWidthPixels - previousElapsedMillis * previousRecord.speedPixelsPerMillis;
        const previousTailPositionX = previousHeadPositionX + previousRecord.textWidthPixels;
        const minimumGapPixels = effectiveFontSizePixels * 0.8;
        if (previousTailPositionX > viewportWidthPixels - minimumGapPixels) {
            return false; // 尻尾がまだ入り切っていない (間隔不足)
        }
        if (newSpeedPixelsPerMillis > previousRecord.speedPixelsPerMillis) {
            // 追いつき判定: 直前の尻尾までの距離を速度差で割った時間が、
            // 直前が流れ切るまでの残り時間より短ければ、いずれ追いついて重なる
            const distanceToClosePixels = viewportWidthPixels - previousTailPositionX + minimumGapPixels;
            const catchUpMillis = distanceToClosePixels / (newSpeedPixelsPerMillis - previousRecord.speedPixelsPerMillis);
            const previousRemainingMillis = previousRecord.durationMillis - previousElapsedMillis;
            if (catchUpMillis < previousRemainingMillis) {
                return false;
            }
        }
        return true;
    }

    /**
     * 直前コメントの尻尾のX座標を返す。直前コメントが無ければ
     * 最も空いているものとして -Infinity を返す。
     * @param {object|null} previousRecord - レーンの直前コメント記録
     * @param {number} currentTimeMillis - 現在時刻
     * @returns {number} 尻尾のX座標
     */
    function previousTailPositionX(previousRecord, currentTimeMillis) {
        if (!previousRecord) {
            return -Infinity;
        }
        const previousElapsedMillis = currentTimeMillis - previousRecord.startTimeMillis;
        return viewportWidthPixels - previousElapsedMillis * previousRecord.speedPixelsPerMillis + previousRecord.textWidthPixels;
    }

    /**
     * 通常配置のレーン選び。置けるレーンの中で、直前コメントの尻尾が
     * 一番左にある (= 最も空いている) レーンを返す。同点なら上を優先する。
     * コメントが続く間は空きレーンを上から使って画面全体へ広がり、
     * 間が空くと上のレーンが先に空くため、一番下まで行かず上へ戻る。
     * @param {number} newSpeedPixelsPerMillis - 新コメントの速度
     * @param {number} currentTimeMillis - 現在時刻
     * @returns {number} レーン番号 (置けるレーンが無ければ -1)
     */
    function chooseSpreadLaneIndex(newSpeedPixelsPerMillis, currentTimeMillis) {
        let chosenLaneIndex = -1;
        let smallestTailPositionX = Infinity;
        for (let laneIndex = 0; laneIndex < laneStates.length; laneIndex++) {
            const laneState = laneStates[laneIndex];
            if (!canPlaceCommentOnLane(laneState, newSpeedPixelsPerMillis, currentTimeMillis)) {
                continue;
            }
            const tailPositionX = previousTailPositionX(laneState.lastSpawnedRecord, currentTimeMillis);
            if (tailPositionX < smallestTailPositionX) {
                smallestTailPositionX = tailPositionX;
                chosenLaneIndex = laneIndex;
            }
        }
        return chosenLaneIndex;
    }

    /**
     * 設定のレーン配置モードに従って通常配置のレーンを選ぶ。
     * - 'spread': 最も空いているレーン (chooseSpreadLaneIndex)
     * - 'sequential': 前回置いたレーンの一つ下から順に探し、
     *   一番下の次は一番上へ戻る。置けないレーンは飛ばす
     * - 'top': 上から順に探して最初に置けたレーン
     * @param {number} newSpeedPixelsPerMillis - 新コメントの速度
     * @param {number} currentTimeMillis - 現在時刻
     * @returns {number} レーン番号 (置けるレーンが無ければ -1)
     */
    function chooseLaneIndex(newSpeedPixelsPerMillis, currentTimeMillis) {
        if (currentSettings.laneMode === 'spread') {
            return chooseSpreadLaneIndex(newSpeedPixelsPerMillis, currentTimeMillis);
        }
        const firstLaneIndexToTry = currentSettings.laneMode === 'sequential' && laneStates.length > 0
            ? sequentialNextLaneIndex % laneStates.length
            : 0;
        for (let laneOffset = 0; laneOffset < laneStates.length; laneOffset++) {
            const candidateLaneIndex = (firstLaneIndexToTry + laneOffset) % laneStates.length;
            if (canPlaceCommentOnLane(laneStates[candidateLaneIndex], newSpeedPixelsPerMillis, currentTimeMillis)) {
                return candidateLaneIndex;
            }
        }
        return -1;
    }

    /**
     * 「重ねて流す」用のレーン選び。直前コメントの尻尾が一番左にある
     * (= 一番流れ進んでいる) レーンを返す。直前コメントが無いレーンは
     * 最優先で返す。レーン自体が1つも無ければ -1。
     * @param {number} currentTimeMillis - 現在時刻
     * @returns {number} レーン番号 (無ければ -1)
     */
    function chooseOverlapLaneIndex(currentTimeMillis) {
        let chosenLaneIndex = -1;
        let smallestTailPositionX = Infinity;
        for (let laneIndex = 0; laneIndex < laneStates.length; laneIndex++) {
            const tailPositionX = previousTailPositionX(laneStates[laneIndex].lastSpawnedRecord, currentTimeMillis);
            if (tailPositionX < smallestTailPositionX) {
                smallestTailPositionX = tailPositionX;
                chosenLaneIndex = laneIndex;
            }
        }
        return chosenLaneIndex;
    }

    /**
     * コメント要素の中身 (テキスト片と絵文字画像) を組み立てる。
     * @param {Array<object>} messageParts - テキスト片と絵文字の列
     * @returns {DocumentFragment} 要素へ入れる中身
     */
    function buildCommentContent(messageParts) {
        const fragment = document.createDocumentFragment();
        for (const part of messageParts) {
            if (part.type === 'text') {
                fragment.appendChild(document.createTextNode(part.text));
            } else if (part.type === 'emoji') {
                const emojiImageElement = document.createElement('img');
                emojiImageElement.src = part.sourceUrl;
                emojiImageElement.alt = part.altText;
                emojiImageElement.style.height = `${effectiveFontSizePixels}px`;
                emojiImageElement.style.width = 'auto';
                emojiImageElement.style.margin = '0 2px';
                emojiImageElement.style.verticalAlign = 'middle';
                emojiImageElement.draggable = false;
                fragment.appendChild(emojiImageElement);
            }
        }
        return fragment;
    }

    /**
     * コメント要素へ WAAPI の流れアニメーションを設定する。
     * transform のアニメーションはコンポジタスレッドが進めるため、
     * ここで登録した後はメインスレッドの仕事は無い。
     * @param {object} record - コメント記録
     * @param {number} startHeadPositionX - 開始時点の先頭X座標
     * @param {number} animationDurationMillis - アニメーションの長さ
     */
    function startFlowAnimation(record, startHeadPositionX, animationDurationMillis) {
        if (record.animation) {
            record.animation.cancel();
        }
        record.animation = record.element.animate(
            [
                { transform: `translateX(${startHeadPositionX}px)` },
                { transform: `translateX(${-record.textWidthPixels}px)` },
            ],
            { duration: animationDurationMillis, easing: 'linear', fill: 'forwards' }
        );
        record.animation.onfinish = () => {
            removeCommentRecord(record);
        };
    }

    /**
     * コメントを画面に出現させる。置き場が無いときは設定 overflowMode に
     * 従う ('drop' = 捨てる (負荷シェディング) / 'overlap' = 一番流れ進んだ
     * レーンへ重ねて出す / 'wait' = 待ち行列に入れて空いたら出す)。
     * 'drop' / 'overlap' では overflowGraceSeconds の猶予の間だけ待ち行列で
     * 空きを待ち、過ぎてから処分する。最大表示数の上限はどの場合も守る。
     * @param {Array<object>} messageParts - テキスト片と絵文字の列
     * @param {string} fillColorValue - 文字色
     * @param {boolean} isPaidComment - 有料コメントかどうか
     */
    function spawnComment(messageParts, fillColorValue, isPaidComment) {
        if (!currentSettings.isEnabled || !overlayContainerElement) {
            return;
        }
        if (attemptSpawnComment(messageParts, fillColorValue, isPaidComment, false)) {
            return;
        }
        if (currentSettings.overflowMode === 'overlap' && currentSettings.overflowGraceSeconds <= 0) {
            // 猶予なしの「重ねて流す」は、その場で重ねて出す。
            if (!attemptSpawnComment(messageParts, fillColorValue, isPaidComment, true)) {
                droppedCommentCount++;
            }
            return;
        }
        if (currentSettings.overflowMode === 'wait' || currentSettings.overflowGraceSeconds > 0) {
            // 「空くまで待つ」、または猶予つきの「捨てる／重ねて流す」:
            // 待ち行列へ入れ、コメントが消えるたびと定期チェックのたびに
            // 出せるか再試行する (drainPendingSpawnQueue)。猶予を過ぎても
            // 出せないときの扱いは overflowMode に従う。
            // 上限を超えた分は古いものから捨てて、捨てた件数に数える。
            pendingSpawnQueue.push({ messageParts, fillColorValue, isPaidComment, queuedAtMillis: performance.now() });
            if (pendingSpawnQueue.length > PENDING_SPAWN_LIMIT) {
                pendingSpawnQueue.shift();
                droppedCommentCount++;
            }
            return;
        }
        droppedCommentCount++;
    }

    /**
     * コメントの出現を実際に試みる。出せたら true、置き場が無ければ false。
     * allowOverlap が true で通常のレーン探しが全滅したときは、一番
     * 流れ進んだレーンへ重ねて出す。
     * @param {Array<object>} messageParts - テキスト片と絵文字の列
     * @param {string} fillColorValue - 文字色
     * @param {boolean} isPaidComment - 有料コメントかどうか
     * @param {boolean} allowOverlap - 重ねて出すことを許すか
     * @returns {boolean} 出せたかどうか
     */
    function attemptSpawnComment(messageParts, fillColorValue, isPaidComment, allowOverlap) {
        if (activeCommentRecords.length >= currentSettings.maxCommentsOnScreen || laneStates.length === 0) {
            return false;
        }
        const textWidthPixels = measureMessagePartsWidth(messageParts);
        const durationMillis = currentSettings.flowDurationSeconds * 1000;
        const speedPixelsPerMillis = (viewportWidthPixels + textWidthPixels) / durationMillis;
        const currentTimeMillis = performance.now();

        let chosenLaneIndex = chooseLaneIndex(speedPixelsPerMillis, currentTimeMillis);
        if (chosenLaneIndex === -1 && allowOverlap) {
            chosenLaneIndex = chooseOverlapLaneIndex(currentTimeMillis);
        }
        if (chosenLaneIndex === -1) {
            return false;
        }
        if (currentSettings.laneMode === 'sequential') {
            sequentialNextLaneIndex = (chosenLaneIndex + 1) % laneStates.length;
        }

        const commentElement = document.createElement('div');
        commentElement.className = FLOW_COMMENT_CLASS_NAME;
        commentElement.style.position = 'absolute';
        commentElement.style.left = '0';
        commentElement.style.top = `${getLaneTopPixels(chosenLaneIndex)}px`;
        commentElement.style.whiteSpace = 'nowrap';
        commentElement.style.font = buildFontSpec();
        commentElement.style.lineHeight = '1.3';
        commentElement.style.color = fillColorValue;
        commentElement.style.userSelect = 'none';
        if (currentSettings.shouldShowOutline) {
            // 縁取りは text-shadow の四方打ちで表現する (Canvas の strokeText 相当)
            const shadowOffset = Math.max(1, Math.round(effectiveFontSizePixels / 18));
            commentElement.style.textShadow = [
                `${shadowOffset}px 0 0 rgba(0,0,0,0.85)`,
                `${-shadowOffset}px 0 0 rgba(0,0,0,0.85)`,
                `0 ${shadowOffset}px 0 rgba(0,0,0,0.85)`,
                `0 ${-shadowOffset}px 0 rgba(0,0,0,0.85)`,
                `${shadowOffset}px ${shadowOffset}px 0 rgba(0,0,0,0.85)`,
                `${-shadowOffset}px ${-shadowOffset}px 0 rgba(0,0,0,0.85)`,
                `${shadowOffset}px ${-shadowOffset}px 0 rgba(0,0,0,0.85)`,
                `${-shadowOffset}px ${shadowOffset}px 0 rgba(0,0,0,0.85)`,
            ].join(', ');
        }
        if (isPaidComment) {
            // 有料コメントは赤い帯を背景に敷いて目立たせる
            commentElement.style.backgroundColor = 'rgba(180, 20, 40, 0.55)';
            commentElement.style.borderRadius = '4px';
            commentElement.style.padding = '0 8px';
        }
        commentElement.appendChild(buildCommentContent(messageParts));
        overlayContainerElement.appendChild(commentElement);

        const record = {
            element: commentElement,
            animation: null,
            laneIndex: chosenLaneIndex,
            startTimeMillis: currentTimeMillis,
            durationMillis: durationMillis,
            speedPixelsPerMillis: speedPixelsPerMillis,
            textWidthPixels: textWidthPixels,
        };
        activeCommentRecords.push(record);
        laneStates[chosenLaneIndex].lastSpawnedRecord = record;
        startFlowAnimation(record, viewportWidthPixels, durationMillis);
        return true;
    }

    /**
     * コメント記録を画面から取り除く (流れ切り・アニメーション張り直し失敗時など)。
     * @param {object} record - 取り除く記録
     */
    function removeCommentRecord(record) {
        const recordIndex = activeCommentRecords.indexOf(record);
        if (recordIndex === -1) {
            return;
        }
        activeCommentRecords.splice(recordIndex, 1);
        if (record.animation) {
            record.animation.cancel();
            record.animation = null;
        }
        record.element.remove();
        const laneState = laneStates[record.laneIndex];
        if (laneState && laneState.lastSpawnedRecord === record) {
            laneState.lastSpawnedRecord = null;
        }
        // 空きができたので、待ち行列の先頭から出せる分を出す。
        drainPendingSpawnQueue();
    }

    /**
     * 待ち行列から、出せるようになったコメントを先頭から順に出す。
     * 先頭が出せなければ後ろも待たせる (順番を保つ)。
     * overflowMode が 'wait' のときは空くまで待ち続ける。'drop' /
     * 'overlap' のときは overflowGraceSeconds の猶予だけ待ち、過ぎたら
     * 捨てる／重ねて出す。
     */
    function drainPendingSpawnQueue() {
        if (!currentSettings.isEnabled || !overlayContainerElement) {
            pendingSpawnQueue.length = 0;
            return;
        }
        const graceMillis = currentSettings.overflowGraceSeconds * 1000;
        while (pendingSpawnQueue.length > 0) {
            const nextSpawn = pendingSpawnQueue[0];
            if (attemptSpawnComment(nextSpawn.messageParts, nextSpawn.fillColorValue, nextSpawn.isPaidComment, false)) {
                pendingSpawnQueue.shift();
                continue;
            }
            if (currentSettings.overflowMode === 'wait') {
                break;
            }
            if (performance.now() - nextSpawn.queuedAtMillis < graceMillis) {
                break;
            }
            // 猶予を過ぎた先頭を、モードに従って処分する。
            if (currentSettings.overflowMode === 'drop') {
                pendingSpawnQueue.shift();
                droppedCommentCount++;
                continue;
            }
            // 'overlap': 重ねても出せない (最大表示数に到達) ときは次回に回す。
            if (!attemptSpawnComment(nextSpawn.messageParts, nextSpawn.fillColorValue, nextSpawn.isPaidComment, true)) {
                break;
            }
            pendingSpawnQueue.shift();
        }
    }

    /** 表示中のコメントをすべて消去する。 */
    function clearAllActiveComments() {
        for (const record of [...activeCommentRecords]) {
            if (record.animation) {
                record.animation.cancel();
                record.animation = null;
            }
            record.element.remove();
        }
        activeCommentRecords.length = 0;
        pendingSpawnQueue.length = 0;
        for (const laneState of laneStates) {
            laneState.lastSpawnedRecord = null;
        }
    }

    /**
     * 安全網: アニメーション終了を取りこぼした記録を定期的に掃除する。
     * タブが裏に回ると WAAPI の進行と実時間がずれることがあるため、
     * 実時間で寿命を大きく過ぎた記録はここで落とす。
     */
    function sweepStaleCommentRecords() {
        const currentTimeMillis = performance.now();
        for (const record of [...activeCommentRecords]) {
            if (currentTimeMillis - record.startTimeMillis > record.durationMillis + 2000) {
                removeCommentRecord(record);
            }
        }
    }

    /* ========================================================
     *  チャット監視 (YouTube ライブチャットの iframe を監視する)
     * ======================================================== */

    // 監視中のチャット文書 (iframe の contentDocument)
    let observedChatDocument = null;

    // 監視中のメッセージ一覧コンテナ要素 (表示モード切替で差し替わることがある)
    let observedItemsContainerElement = null;

    // 監視を付けた時刻 (直後の過去ログ一斉追加を無視するため)
    let chatObserverAttachedTimeMillis = 0;

    // チャット監視用の MutationObserver
    let chatMutationObserver = null;

    // 重複判定: 処理済みメッセージIDの集合と順序
    const recentMessageIdSet = new Set();
    const recentMessageIdOrder = [];

    /**
     * 処理済みメッセージIDを覚える (上限を超えたら古いものから忘れる)。
     * @param {string} messageId - チャット要素のID
     */
    function rememberProcessedMessageId(messageId) {
        recentMessageIdSet.add(messageId);
        recentMessageIdOrder.push(messageId);
        if (recentMessageIdOrder.length > MAX_REMEMBERED_MESSAGE_IDS) {
            const oldestMessageId = recentMessageIdOrder.shift();
            recentMessageIdSet.delete(oldestMessageId);
        }
    }

    /**
     * メッセージ要素の中身を「テキスト片と絵文字画像」の列 (パーツ) に分解する。
     * Canvas 版と違い、絵文字は画像のまま流せるのが DOM 版の利点
     * (アニメーション絵文字もブラウザがそのまま動かしてくれる)。
     * @param {Node} rootNode - 走査の起点要素
     * @returns {Array<object>} パーツの列
     */
    function extractMessageParts(rootNode) {
        const messageParts = [];
        let visitedNodeCount = 0;

        /** テキスト片を追加する (直前がテキスト片なら連結する)。 */
        function appendTextPart(text) {
            if (!text) {
                return;
            }
            const lastPart = messageParts[messageParts.length - 1];
            if (lastPart && lastPart.type === 'text') {
                lastPart.text += text;
            } else {
                messageParts.push({ type: 'text', text: text });
            }
        }

        /** ノードを再帰的にたどってパーツを集める。 */
        function walkNodeTree(currentNode) {
            if (visitedNodeCount > 300) {
                return;
            }
            visitedNodeCount++;
            if (currentNode.nodeType === Node.TEXT_NODE) {
                appendTextPart(currentNode.nodeValue || '');
                return;
            }
            if (currentNode.nodeType !== Node.ELEMENT_NODE) {
                return;
            }
            const elementNode = currentNode;
            if (elementNode.tagName === 'IMG') {
                const sourceUrl = elementNode.getAttribute('src') || '';
                if (sourceUrl) {
                    messageParts.push({ type: 'emoji', sourceUrl: sourceUrl, altText: elementNode.getAttribute('alt') || '' });
                } else {
                    appendTextPart(elementNode.getAttribute('alt') || '');
                }
                return;
            }
            if (elementNode.tagName === 'BR') {
                appendTextPart(' ');
                return;
            }
            for (const childNode of elementNode.childNodes) {
                walkNodeTree(childNode);
            }
        }

        walkNodeTree(rootNode);
        // テキスト片の空白を整える (先頭・末尾の空白と連続空白)
        for (const part of messageParts) {
            if (part.type === 'text') {
                part.text = part.text.replace(/\s+/g, ' ');
            }
        }
        return messageParts.filter((part) => part.type !== 'text' || part.text.length > 0);
    }

    /**
     * パーツ列からプレーンテキストを作る (NGワード判定や長さ制限用)。
     * 絵文字は alt テキストとして数える。
     * @param {Array<object>} messageParts - パーツの列
     * @returns {string} プレーンテキスト
     */
    function buildPlainTextFromParts(messageParts) {
        return messageParts
            .map((part) => (part.type === 'text' ? part.text : part.altText))
            .join('')
            .trim();
    }

    /**
     * パーツ列を最大文字数で切り詰める (絵文字は1文字として数える)。
     * @param {Array<object>} messageParts - パーツの列
     * @returns {Array<object>} 切り詰めたパーツの列
     */
    function truncateMessageParts(messageParts) {
        const truncatedParts = [];
        let totalLength = 0;
        for (const part of messageParts) {
            if (totalLength >= MAX_MESSAGE_LENGTH) {
                break;
            }
            if (part.type === 'emoji') {
                truncatedParts.push(part);
                totalLength += 1;
            } else {
                const remainingLength = MAX_MESSAGE_LENGTH - totalLength;
                const text = part.text.slice(0, remainingLength);
                if (text) {
                    truncatedParts.push({ type: 'text', text: text });
                }
                totalLength += text.length;
            }
        }
        return truncatedParts;
    }

    /**
     * チャットのメッセージ要素1件を受け取り、パーツ化してスポーンする。
     * @param {Element} messageRendererElement - yt-live-chat-*-renderer 要素
     */
    function handleIncomingChatMessage(messageRendererElement) {
        // 重複防止: 要素にIDがあれば、同じIDは二度処理しない
        const messageId = messageRendererElement.getAttribute('id');
        if (messageId) {
            if (recentMessageIdSet.has(messageId)) {
                return;
            }
            rememberProcessedMessageId(messageId);
        }

        const tagNameLowercase = messageRendererElement.tagName.toLowerCase();
        const isPaidComment = tagNameLowercase.includes('paid');
        const isMembershipComment = tagNameLowercase.includes('membership');

        // 本文の在りかは種類で違う。通常・有料は #message、メンバーシップは見出し側
        let messageParts = [];
        const messageBodyElement = messageRendererElement.querySelector('#message');
        if (messageBodyElement) {
            messageParts = extractMessageParts(messageBodyElement);
        }
        if (messageParts.length === 0 && isMembershipComment) {
            const membershipHeaderElement = messageRendererElement.querySelector('#header-primary-text, #header-subtext');
            if (membershipHeaderElement) {
                messageParts = extractMessageParts(membershipHeaderElement);
            }
        }
        if (messageParts.length === 0) {
            return; // 流す中身が無いものは捨てる
        }
        messageParts = truncateMessageParts(messageParts);

        // 投稿者名を付ける設定のときだけ先頭にテキスト片として足す
        if (currentSettings.shouldShowAuthorName) {
            const authorNameElement = messageRendererElement.querySelector('#author-name');
            const authorNameText = authorNameElement ? authorNameElement.textContent.trim() : '';
            if (authorNameText) {
                messageParts.unshift({ type: 'text', text: `${authorNameText}: ` });
            }
        }

        // NGワード判定 (スポーン直前の1回だけ)
        const plainText = buildPlainTextFromParts(messageParts);
        for (const blockedWord of getBlockedWordList()) {
            if (plainText.includes(blockedWord)) {
                return;
            }
        }

        let fillColorValue = '#ffffff';
        if (isPaidComment) {
            fillColorValue = '#ffe082'; // スーパーチャットは金色文字 + 帯 (要素の背景)
        } else if (isMembershipComment) {
            fillColorValue = '#a5d6a7'; // メンバーシップは薄緑
        }
        spawnComment(messageParts, fillColorValue, isPaidComment);
    }

    /**
     * チャットのメッセージ一覧コンテナを探す。
     * @param {Document} chatDocument - チャット iframe の文書
     * @returns {Element|null} 見つかれば一覧コンテナ要素
     */
    function findChatItemsContainer(chatDocument) {
        return chatDocument.querySelector('yt-live-chat-item-list-renderer #items')
            || chatDocument.querySelector('#chat #items')
            || chatDocument.querySelector('yt-live-chat-app #items');
    }

    /**
     * チャット iframe を探し、監視が付いていなければ付ける。
     * 定期チェック (約1.5秒に1回) から呼ばれる前提で、やることは要素の有無確認だけに絞ってある。
     */
    function tryAttachChatObserver() {
        const chatFrameElement = document.querySelector('#chatframe');
        if (!chatFrameElement) {
            return;
        }
        let chatDocument = null;
        try {
            chatDocument = chatFrameElement.contentDocument;
        } catch (frameAccessError) {
            return;
        }
        if (!chatDocument) {
            return;
        }
        const itemsContainerElement = findChatItemsContainer(chatDocument);
        if (!itemsContainerElement) {
            return;
        }
        // 文書もコンテナも同じなら監視は付いている。どちらか差し替わっていたら付け直す
        if (chatDocument === observedChatDocument && itemsContainerElement === observedItemsContainerElement) {
            return;
        }
        if (chatMutationObserver) {
            chatMutationObserver.disconnect();
        }
        observedChatDocument = chatDocument;
        observedItemsContainerElement = itemsContainerElement;
        chatObserverAttachedTimeMillis = performance.now();

        chatMutationObserver = new MutationObserver((mutationRecords) => {
            // 監視直後の過去ログ一斉追加は丸ごと無視してバーストを防ぐ
            if (performance.now() - chatObserverAttachedTimeMillis < INITIAL_BURST_IGNORE_MILLIS) {
                return;
            }
            let processedCountInBatch = 0;
            for (const mutationRecord of mutationRecords) {
                for (const addedNode of mutationRecord.addedNodes) {
                    if (processedCountInBatch >= MAX_MESSAGES_PER_MUTATION_BATCH) {
                        droppedCommentCount++;
                        continue;
                    }
                    if (addedNode.nodeType !== Node.ELEMENT_NODE) {
                        continue;
                    }
                    const addedTagName = addedNode.tagName.toLowerCase();
                    if (!addedTagName.startsWith('yt-live-chat-') || !addedTagName.endsWith('-renderer')) {
                        continue;
                    }
                    if (addedTagName.includes('ticker') || addedTagName.includes('banner') || addedTagName.includes('poll')) {
                        continue; // 上部固定表示や投票など、流す対象ではないもの
                    }
                    processedCountInBatch++;
                    handleIncomingChatMessage(addedNode);
                }
            }
        });
        // 一覧コンテナの「子要素の追加」だけを見る。subtree は追わない (監視コストを最小にする)
        chatMutationObserver.observe(itemsContainerElement, { childList: true, subtree: false });
    }

    /* ========================================================
     *  設定パネル (画面右上に重ねる小さな設定UI)
     * ======================================================== */

    // 設定パネルのルート要素 (初回表示時に作る)
    let settingsPanelElement = null;

    // パネル内の統計表示要素
    let settingsPanelStatsElement = null;

    // パネル表示中だけ回す統計更新タイマー
    let settingsPanelStatsTimerId = null;

    /**
     * ラベル付き入力行を1つ作る共通ヘルパー。
     * @param {string} labelText - 左側に表示するラベル
     * @param {HTMLElement} inputElement - 右側に置く入力要素
     * @returns {HTMLDivElement} 完成した行要素
     */
    function createSettingsRow(labelText, inputElement) {
        const rowElement = document.createElement('div');
        rowElement.style.display = 'flex';
        rowElement.style.alignItems = 'center';
        rowElement.style.justifyContent = 'space-between';
        rowElement.style.gap = '10px';
        rowElement.style.margin = '8px 0';
        const labelElement = document.createElement('label');
        labelElement.textContent = labelText;
        labelElement.style.flex = '1';
        rowElement.appendChild(labelElement);
        rowElement.appendChild(inputElement);
        return rowElement;
    }

    /**
     * 数値スライダー入力を作る。スライダーの右に現在の値を数字で表示し、
     * 動かすたびに値表示も追従させる。
     * @param {number} minimumValue - 最小値
     * @param {number} maximumValue - 最大値
     * @param {number} stepValue - 刻み
     * @param {number} currentValue - 現在の値
     * @param {function} onChangeValue - 値が変わったときのコールバック
     * @param {function} [formatValueText] - 値の表示整形 (省略時はそのまま文字列化)
     * @returns {HTMLDivElement} スライダーと値表示を並べた要素
     */
    function createRangeInput(minimumValue, maximumValue, stepValue, currentValue, onChangeValue, formatValueText) {
        const formatValue = typeof formatValueText === 'function' ? formatValueText : (value) => String(value);
        const containerElement = document.createElement('div');
        containerElement.style.display = 'flex';
        containerElement.style.alignItems = 'center';
        containerElement.style.gap = '8px';

        const inputElement = document.createElement('input');
        inputElement.type = 'range';
        inputElement.min = String(minimumValue);
        inputElement.max = String(maximumValue);
        inputElement.step = String(stepValue);
        inputElement.value = String(currentValue);
        inputElement.style.width = '110px';

        const valueDisplayElement = document.createElement('span');
        valueDisplayElement.textContent = formatValue(Number(inputElement.value));
        valueDisplayElement.style.minWidth = '42px';
        valueDisplayElement.style.textAlign = 'right';
        valueDisplayElement.style.color = '#ddd';
        valueDisplayElement.style.fontVariantNumeric = 'tabular-nums';

        inputElement.addEventListener('input', () => {
            const newValue = Number(inputElement.value);
            valueDisplayElement.textContent = formatValue(newValue);
            onChangeValue(newValue);
        });

        containerElement.appendChild(inputElement);
        containerElement.appendChild(valueDisplayElement);
        return containerElement;
    }

    /** テキスト入力を作る (入力確定 = change イベントでコールバックする)。 */
    function createTextInput(currentValue, onChangeValue) {
        const inputElement = document.createElement('input');
        inputElement.type = 'text';
        inputElement.value = currentValue;
        inputElement.style.width = '150px';
        inputElement.addEventListener('change', () => {
            onChangeValue(inputElement.value);
        });
        return inputElement;
    }

    /**
     * 選択肢入力を作る。
     * @param {Array<object>} options - 選択肢の列 ({ value, label })
     * @param {string} currentValue - 現在の値
     * @param {function} onChangeValue - 値が変わったときのコールバック
     * @returns {HTMLSelectElement} 選択要素
     */
    function createSelectInput(options, currentValue, onChangeValue) {
        const inputElement = document.createElement('select');
        for (const option of options) {
            const optionElement = document.createElement('option');
            optionElement.value = option.value;
            optionElement.textContent = option.label;
            inputElement.appendChild(optionElement);
        }
        inputElement.value = currentValue;
        inputElement.style.width = '150px';
        inputElement.addEventListener('change', () => {
            onChangeValue(inputElement.value);
        });
        return inputElement;
    }

    /** チェックボックス入力を作る。 */
    function createCheckboxInput(currentValue, onChangeValue) {
        const inputElement = document.createElement('input');
        inputElement.type = 'checkbox';
        inputElement.checked = currentValue;
        inputElement.addEventListener('change', () => {
            onChangeValue(inputElement.checked);
        });
        return inputElement;
    }

    /** 設定変更後に効かせる表示まわりの反映 (透過度・有効無効・レイアウト)。 */
    function applySettingsToOverlay() {
        if (overlayContainerElement) {
            overlayContainerElement.style.opacity = String(currentSettings.opacity);
            overlayContainerElement.style.display = currentSettings.isEnabled ? '' : 'none';
        }
        if (!currentSettings.isEnabled) {
            clearAllActiveComments();
        }
    }

    /** 文字サイズやレイアウトに関わる設定変更後の反映。 */
    function applyLayoutSettings() {
        textWidthCache.clear();
        if (attachedPlayerElement) {
            const previousWidthPixels = viewportWidthPixels;
            applyPlayerSize();
            relayoutActiveComments(previousWidthPixels);
        }
    }

    /** 設定パネルを組み立てる (初回だけ)。 */
    function buildSettingsPanel() {
        settingsPanelElement = document.createElement('div');
        settingsPanelElement.id = SETTINGS_PANEL_ELEMENT_ID;
        settingsPanelElement.style.position = 'fixed';
        settingsPanelElement.style.top = '60px';
        settingsPanelElement.style.right = '16px';
        settingsPanelElement.style.zIndex = '9999';
        settingsPanelElement.style.backgroundColor = 'rgba(20, 20, 24, 0.95)';
        settingsPanelElement.style.color = '#f1f1f1';
        settingsPanelElement.style.border = '1px solid #444';
        settingsPanelElement.style.borderRadius = '8px';
        settingsPanelElement.style.padding = '12px 14px';
        settingsPanelElement.style.width = '340px';
        settingsPanelElement.style.fontSize = '13px';
        settingsPanelElement.style.fontFamily = 'sans-serif';
        settingsPanelElement.style.display = 'none';

        const titleElement = document.createElement('div');
        titleElement.textContent = 'ニコニコ風コメント (DOM版) 設定';
        titleElement.style.fontWeight = 'bold';
        titleElement.style.marginBottom = '6px';
        settingsPanelElement.appendChild(titleElement);

        settingsPanelElement.appendChild(createSettingsRow('コメント表示',
            createCheckboxInput(currentSettings.isEnabled, (value) => {
                currentSettings.isEnabled = value;
                saveSettings();
                applySettingsToOverlay();
            })));
        settingsPanelElement.appendChild(createSettingsRow('文字サイズ',
            createRangeInput(12, 96, 2, currentSettings.baseFontSizePixels, (value) => {
                currentSettings.baseFontSizePixels = value;
                saveSettings();
                applyLayoutSettings();
            }, (value) => `${value}px`)));
        settingsPanelElement.appendChild(createSettingsRow('フォント名',
            createTextInput(currentSettings.fontFamilyName, (value) => {
                currentSettings.fontFamilyName = sanitizeFontFamilyName(value);
                saveSettings();
                // フォントが変わると文字幅が変わるので、幅キャッシュは捨てる
                // (既に流れているコメントはそのまま、次に流れるものから新しいフォントになる)
                textWidthCache.clear();
            })));
        settingsPanelElement.appendChild(createSettingsRow('透過度',
            createRangeInput(0.1, 1, 0.05, currentSettings.opacity, (value) => {
                currentSettings.opacity = value;
                saveSettings();
                applySettingsToOverlay();
            }, (value) => value.toFixed(2))));
        settingsPanelElement.appendChild(createSettingsRow('横切る秒数',
            createRangeInput(2, 15, 0.5, currentSettings.flowDurationSeconds, (value) => {
                currentSettings.flowDurationSeconds = value;
                saveSettings();
            }, (value) => `${value.toFixed(1)}秒`)));
        settingsPanelElement.appendChild(createSettingsRow('最大表示数',
            createRangeInput(5, 200, 5, currentSettings.maxCommentsOnScreen, (value) => {
                currentSettings.maxCommentsOnScreen = value;
                saveSettings();
            }, (value) => `${value}件`)));
        settingsPanelElement.appendChild(createSettingsRow('レーン配置モード',
            createSelectInput([
                { value: 'spread', label: '均等にばらける' },
                { value: 'sequential', label: '上から順番' },
                { value: 'top', label: '上から優先' },
            ], currentSettings.laneMode, (value) => {
                currentSettings.laneMode = (value === 'sequential' || value === 'top') ? value : 'spread';
                sequentialNextLaneIndex = 0;
                saveSettings();
            })));
        settingsPanelElement.appendChild(createSettingsRow('レーンが埋まっているとき',
            createSelectInput([
                { value: 'drop', label: '捨てる' },
                { value: 'overlap', label: '重ねて流す' },
                { value: 'wait', label: '空くまで待つ' },
            ], currentSettings.overflowMode, (value) => {
                currentSettings.overflowMode = (value === 'overlap' || value === 'wait') ? value : 'drop';
                saveSettings();
            })));
        settingsPanelElement.appendChild(createSettingsRow('捨てる／重ねるまでの猶予',
            createRangeInput(0, 5, 0.5, currentSettings.overflowGraceSeconds, (value) => {
                currentSettings.overflowGraceSeconds = value;
                saveSettings();
            }, (value) => `${value.toFixed(1)}秒`)));
        settingsPanelElement.appendChild(createSettingsRow('表示エリア (縦の割合)',
            createRangeInput(0.3, 1, 0.02, currentSettings.displayAreaRatio, (value) => {
                currentSettings.displayAreaRatio = value;
                saveSettings();
                applyLayoutSettings();
            }, (value) => `${Math.round(value * 100)}%`)));
        settingsPanelElement.appendChild(createSettingsRow('文字の縁取り',
            createCheckboxInput(currentSettings.shouldShowOutline, (value) => {
                currentSettings.shouldShowOutline = value;
                saveSettings();
            })));
        settingsPanelElement.appendChild(createSettingsRow('投稿者名を付ける',
            createCheckboxInput(currentSettings.shouldShowAuthorName, (value) => {
                currentSettings.shouldShowAuthorName = value;
                saveSettings();
            })));

        const blockedWordsLabel = document.createElement('div');
        blockedWordsLabel.textContent = 'NGワード (1行に1つ)';
        blockedWordsLabel.style.margin = '8px 0 4px';
        settingsPanelElement.appendChild(blockedWordsLabel);
        const blockedWordsInput = document.createElement('textarea');
        blockedWordsInput.rows = 3;
        blockedWordsInput.style.width = '100%';
        blockedWordsInput.style.boxSizing = 'border-box';
        blockedWordsInput.value = currentSettings.blockedWordsText;
        blockedWordsInput.addEventListener('input', () => {
            currentSettings.blockedWordsText = blockedWordsInput.value;
            saveSettings();
        });
        settingsPanelElement.appendChild(blockedWordsInput);

        settingsPanelStatsElement = document.createElement('div');
        settingsPanelStatsElement.style.marginTop = '8px';
        settingsPanelStatsElement.style.color = '#aaa';
        settingsPanelElement.appendChild(settingsPanelStatsElement);

        const closeButton = document.createElement('button');
        closeButton.textContent = '閉じる';
        closeButton.style.marginTop = '8px';
        closeButton.addEventListener('click', () => {
            toggleSettingsPanel(false);
        });
        settingsPanelElement.appendChild(closeButton);

        document.body.appendChild(settingsPanelElement);
    }

    /** 統計表示を最新化する。 */
    function refreshSettingsPanelStats() {
        if (settingsPanelStatsElement) {
            settingsPanelStatsElement.textContent = `表示中: ${activeCommentRecords.length} 件 / レーン数: ${laneStates.length} / 混雑で省略: ${droppedCommentCount} 件`;
        }
    }

    /**
     * 設定パネルの表示/非表示を切り替える。
     * @param {boolean} [forceVisible] - 指定時はその状態にする
     */
    function toggleSettingsPanel(forceVisible) {
        if (!settingsPanelElement) {
            buildSettingsPanel();
        }
        const shouldShow = typeof forceVisible === 'boolean'
            ? forceVisible
            : settingsPanelElement.style.display === 'none';
        settingsPanelElement.style.display = shouldShow ? 'block' : 'none';
        if (settingsPanelStatsTimerId !== null) {
            window.clearInterval(settingsPanelStatsTimerId);
            settingsPanelStatsTimerId = null;
        }
        if (shouldShow) {
            refreshSettingsPanelStats();
            settingsPanelStatsTimerId = window.setInterval(refreshSettingsPanelStats, 500);
        }
    }

    /** 表示ON/OFFを切り替える (Alt+Shift+O とメニュー用)。 */
    function toggleCommentsEnabled() {
        currentSettings.isEnabled = !currentSettings.isEnabled;
        saveSettings();
        applySettingsToOverlay();
    }

    /* ========================================================
     *  初期化
     * ======================================================== */

    // プレイヤーのリサイズ監視
    let playerResizeObserver = null;

    /** プレイヤー要素への ResizeObserver を用意する (接続先が変わったら張り直す)。 */
    function ensurePlayerResizeObserver() {
        if (!attachedPlayerElement) {
            return;
        }
        if (!playerResizeObserver) {
            playerResizeObserver = new ResizeObserver(handlePlayerResize);
        }
        playerResizeObserver.disconnect();
        playerResizeObserver.observe(attachedPlayerElement);
    }

    /** 定期チェック: オーバーレイ接続・チャット監視・掃除をまとめて行う。 */
    function runPeriodicMaintenance() {
        const wasAttached = ensureOverlayContainerAttached();
        if (wasAttached) {
            ensurePlayerResizeObserver();
        }
        tryAttachChatObserver();
        sweepStaleCommentRecords();
        // 安全網: リサイズでレーンが増えた場合など、コメントの消去を
        // 伴わずに空きができたケースでも待ち行列を進める。
        drainPendingSpawnQueue();
    }

    // 定期チェックのタイマーID (watch ページに居る間だけ動かす。null は停止中)
    let maintenanceIntervalId = null;

    /**
     * 現在 watch ページ (動画ページ) に居るかどうか。
     * @returns {boolean} watch ページなら true
     */
    function isCurrentlyWatchPage() {
        return window.location.pathname === '/watch';
    }

    /** watch ページを離れたときの後片付け (監視を外し、表示中コメントを消す)。 */
    function teardownWatchPageFeatures() {
        if (chatMutationObserver) {
            chatMutationObserver.disconnect();
            chatMutationObserver = null;
        }
        observedChatDocument = null;
        observedItemsContainerElement = null;
        clearAllActiveComments();
        if (playerResizeObserver) {
            playerResizeObserver.disconnect();
        }
        // オーバーレイの箱はプレイヤー要素ごと YouTube 側に破棄されるので、参照だけ手放す
        overlayContainerElement = null;
        attachedPlayerElement = null;
    }

    /**
     * 現在のページに応じて定期チェックを開始/停止する。
     * SPA 遷移の検知 (下記の yt-navigate-finish など) から呼ばれる。
     * watch ページではチャット iframe の遅延読み込みや差し替えに追随するため
     * 定期チェックを回し続け、それ以外のページでは完全に止める。
     */
    function updateMaintenanceStateForCurrentPage() {
        if (isCurrentlyWatchPage()) {
            runPeriodicMaintenance();
            if (maintenanceIntervalId === null) {
                maintenanceIntervalId = window.setInterval(runPeriodicMaintenance, 1500);
            }
        } else {
            if (maintenanceIntervalId !== null) {
                window.clearInterval(maintenanceIntervalId);
                maintenanceIntervalId = null;
            }
            teardownWatchPageFeatures();
        }
    }

    // SPA 遷移の検知その1: YouTube 自身が発する遷移完了イベント。
    // 状態をリセットしてから、遷移先に応じて定期チェックを開始/停止する
    document.addEventListener('yt-navigate-finish', () => {
        clearAllActiveComments();
        observedChatDocument = null;
        observedItemsContainerElement = null;
        updateMaintenanceStateForCurrentPage();
    });

    // SPA 遷移の検知その2 (保険): 履歴の前後移動でも切り替える
    window.addEventListener('popstate', () => {
        updateMaintenanceStateForCurrentPage();
    });

    // SPA 遷移の検知その3 (保険): ページタイトルは遷移のたびに変わるので、
    // その変化でも再判定する。yt-navigate-finish の仕様が将来変わっても
    // タイトル監視が残っていれば追随できる
    if (document.head) {
        const titleChangeObserver = new MutationObserver(() => {
            updateMaintenanceStateForCurrentPage();
        });
        titleChangeObserver.observe(document.head, { childList: true, subtree: true, characterData: true });
    }

    // キーボードショートカット: Alt+Shift+N で設定、Alt+Shift+O で表示切替
    document.addEventListener('keydown', (keyboardEvent) => {
        if (!keyboardEvent.altKey || !keyboardEvent.shiftKey) {
            return;
        }
        if (keyboardEvent.code === 'KeyN') {
            toggleSettingsPanel();
        } else if (keyboardEvent.code === 'KeyO') {
            toggleCommentsEnabled();
        }
    });

    // Tampermonkey メニューからも開けるようにする
    if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('ニコニコ風コメント (DOM版) 設定を開く', () => toggleSettingsPanel());
        GM_registerMenuCommand('コメント表示のON/OFFを切り替える', () => toggleCommentsEnabled());
    }

    // 拡張機能版: ツールバーのアイコンがクリックされると background から
    // メッセージが届くので、それで設定パネルを開閉する。
    // Tampermonkey 環境には chrome.runtime が無いため、この登録は丸ごと素通りする
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener((message) => {
            if (message && message.type === 'nico-dom:toggle-settings') {
                toggleSettingsPanel();
            }
        });
    }

    // 起動時点のページに応じて開始する (watch 以外で開かれたら何も回さない)
    updateMaintenanceStateForCurrentPage();
})();
