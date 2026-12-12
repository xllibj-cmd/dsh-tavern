// 与 dsh-web-mobile 的抽屉断点一致；触屏笔记本不应仅因 coarse pointer 变成手机布局。
// 宿主的插槽使用 display:contents 包装；它不占空间，但仍参与 CSS / DOM 选择器匹配。
const TAVERN_HEADER_SELECTOR = '[data-slot="conversation.session.header"] > header, [data-phase] > header';
const TAVERN_MOBILE_QUERY = "(max-width: 1023px)";
function narrowLayout() { return typeof window.matchMedia === "function" && window.matchMedia(TAVERN_MOBILE_QUERY).matches; }

function installVisualViewportPin(doc) {
    const view = doc && doc.defaultView;
    if (!view || !doc.documentElement) return function () {};
    const html = doc.documentElement;
    const vv = view.visualViewport;
    const narrow = view.matchMedia(TAVERN_MOBILE_QUERY);
    const touch = view.matchMedia("(pointer: coarse)");
    const properties = ["--dsh-vv-top", "--dsh-vv-height", "--dsh-composer-offset", "--dsh-sheet-max", "--dsh-header-bottom", "--dsh-composer-left", "--dsh-composer-width"];
    const previous = properties.map(name => [name, html.style.getPropertyValue(name), html.style.getPropertyPriority(name)]);
    let frame = 0, disposed = false, seat = null, header = null, compactStack = null;
    let dockFrame = null;
    const pinnedPadding = new Map();
    const observer = typeof view.ResizeObserver === "function" ? new view.ResizeObserver(schedule) : null;
    function setPx(name, value) {
        const next = Math.max(0, Math.round(value)) + "px";
        // 上游移动插件也观察 style，避免每次流式更新触发无意义的全树协调。
        if (html.style.getPropertyValue(name) !== next) html.style.setProperty(name, next);
    }
    function restore() {
        for (const [name, value, priority] of previous) {
            if (value) html.style.setProperty(name, value, priority);
            else html.style.removeProperty(name);
        }
    }
    function pinHarmonyFrame(next, edges = []) {
        for (const [edge, previous] of pinnedPadding) {
            if (dockFrame === next && edges.includes(edge)) continue;
            if (dockFrame.style.getPropertyValue(edge) === "0px" &&
                dockFrame.style.getPropertyPriority(edge) === "important") {
                const [value, priority] = previous;
                if (value) dockFrame.style.setProperty(edge, value, priority);
                else dockFrame.style.removeProperty(edge);
            }
            pinnedPadding.delete(edge);
        }
        dockFrame = next;
        if (!next) return;
        for (const edge of edges) {
            if (!pinnedPadding.has(edge)) pinnedPadding.set(edge,
                [next.style.getPropertyValue(edge), next.style.getPropertyPriority(edge)]);
            if (next.style.getPropertyValue(edge) !== "0px" || next.style.getPropertyPriority(edge) !== "important") {
                next.style.setProperty(edge, "0px", "important");
            }
        }
    }
    function compactHarmonyDock(allowed) {
        const stats = seat?.querySelector("[data-composer-stats]");
        const stack = stats?.closest('[class$="_composerStack"]');
        if (compactStack && compactStack !== stack) {
            compactStack.style.removeProperty("--dsh-harmony-dock-trim");
            compactStack = null;
        }
        if (!allowed || !stats || !stack || stack.parentElement !== seat) {
            compactStack?.style.removeProperty("--dsh-harmony-dock-trim");
            compactStack = null;
            return;
        }
        const seatBottom = seat.getBoundingClientRect().bottom;
        const statsBox = stats.getBoundingClientRect();
        if (!(statsBox.height > 0)) {
            compactStack?.style.removeProperty("--dsh-harmony-dock-trim");
            compactStack = null;
            return;
        }
        let last = statsBox.bottom;
        // Ignore floating controls outside the seat, but protect any in-flow tools below stats.
        for (const element of stack.querySelectorAll('button, input, select, textarea, [tabindex], [role="status"]')) {
            const rect = element.getBoundingClientRect();
            if (rect.height > 0 && rect.width > 0 && rect.top >= statsBox.top && rect.bottom <= seatBottom + 1 &&
                view.getComputedStyle(element).visibility !== "hidden") last = Math.max(last, rect.bottom);
        }
        const previous = parseFloat(stack.style.getPropertyValue("--dsh-harmony-dock-trim")) || 0;
        const trim = Math.min(36, Math.max(0, Math.floor(seatBottom - last + previous - 4)));
        if (trim !== previous) stack.style.setProperty("--dsh-harmony-dock-trim", trim + "px");
        compactStack = stack;
    }
    function rebind() {
        const nextSeat = doc.querySelector("[data-composer-seat]");
        const nextHeader = doc.querySelector(TAVERN_HEADER_SELECTOR);
        if (seat === nextSeat && header === nextHeader) return;
        observer?.disconnect();
        seat = nextSeat; header = nextHeader;
        for (const element of [seat, header]) if (element) observer?.observe(element);
        // A capped seat keeps its own box size while content grows, so watch its children too.
        if (seat) for (const child of seat.children) observer?.observe(child);
    }
    function sync() {
        frame = 0;
        if (disposed) return;
        html.classList.toggle("dsh-tavern-coarse-play", narrow.matches);
        if (!narrow.matches && !touch.matches) {
            html.classList.remove("dsh-tavern-viewport-pinned", "dsh-tavern-short-viewport", "dsh-tavern-seat-scroll");
            pinHarmonyFrame(null);
            compactHarmonyDock(false);
            restore();
            return;
        }
        // 双指缩放时保留原布局供用户平移查看；不能把缩放误判成软键盘。
        if (vv && Math.abs(vv.scale - 1) > 0.02) return;
        rebind();
        const height = vv ? vv.height : view.innerHeight;
        const top = vv ? vv.offsetTop : 0;
        if (!(height > 0)) return;
        setPx("--dsh-vv-top", top);
        setPx("--dsh-vv-height", height);
        html.classList.add("dsh-tavern-viewport-pinned");
        // 整个外壳使用可视区高度，输入条仍贴外壳底部，避免重复叠加键盘补偿。
        const headerBottom = header ? header.getBoundingClientRect().bottom - top : 44;
        setPx("--dsh-header-bottom", headerBottom);
        // 横屏键盘下优先保留编辑和发送；展开列表改为可关闭的覆盖层。
        html.classList.toggle("dsh-tavern-short-viewport", height - headerBottom < 280);
        const stats = seat?.querySelector("[data-composer-stats]");
        const scope = seat?.closest('.pI_x6G_frame, [data-slot="root"] > [class*="_frame"]');
        // The shell already ends at visualViewport above the keyboard.
        // A system-gesture inset there (or in landscape) only adds a second gap.
        const keyboardShown = html.getAttribute("data-dsh-host-keyboard") === "shown";
        const activeHarmonyChat = html.getAttribute("data-dsh-host-edge-to-edge") === "true" &&
            Boolean(seat?.closest('[data-phase="active"]'));
        const edges = [];
        if (activeHarmonyChat && (keyboardShown || Boolean(stats?.getBoundingClientRect().height))) {
            edges.push("padding-bottom");
        }
        // The inline inset owner is the same one used for the confirmed bottom fix.
        if (activeHarmonyChat && view.matchMedia("(orientation: landscape)").matches) {
            edges.push("padding-left", "padding-right");
        }
        pinHarmonyFrame(edges.length ? scope ?? null : null, scope ? edges : []);
        const trimmed = parseFloat(compactStack?.style.getPropertyValue("--dsh-harmony-dock-trim")) || 0;
        const dockScrolls = Boolean(seat && seat.scrollHeight > seat.clientHeight + trimmed + 1);
        compactHarmonyDock(html.getAttribute("data-dsh-host-edge-to-edge") === "true" &&
            !dockScrolls &&
            Boolean(seat?.closest('[data-phase="active"]')));
        const pin = seat || doc.querySelector("[data-composer-card]");
        if (pin) {
            const rectTop = pin.getBoundingClientRect().top;
            const card = doc.querySelector('[data-composer-card]') || pin;
            const bounds = card.getBoundingClientRect();
            // 平板多栏布局中浮层只覆盖当前聊天列，不跨过左右侧栏。
            setPx("--dsh-composer-left", bounds.left);
            setPx("--dsh-composer-width", bounds.width);
            setPx("--dsh-composer-offset", composerOffsetPx(view.innerHeight, top, rectTop));
            setPx("--dsh-sheet-max", sheetMaxPx(height, rectTop - top, headerBottom));
        } else {
            html.style.removeProperty("--dsh-composer-offset");
            html.style.removeProperty("--dsh-sheet-max");
            html.style.removeProperty("--dsh-composer-left");
            html.style.removeProperty("--dsh-composer-width");
        }
        // Only scroll the seat when its content really exceeds the cap: a scrolling seat clips
        // every menu that opens upward from the composer (更多, access mode, model picker).
        html.classList.toggle("dsh-tavern-seat-scroll", Boolean(seat && seat.scrollHeight > seat.clientHeight +
            (parseFloat(compactStack?.style.getPropertyValue("--dsh-harmony-dock-trim")) || 0) + 1));
    }

    function schedule() {
        if (!disposed && !frame) frame = view.requestAnimationFrame(sync);
    }
    // 会话切换会替换 seat；只在结构锚点变化时重新测量，不遍历流式正文。
    const mutations = typeof view.MutationObserver === "function" && doc.body ? new view.MutationObserver(records => {
        if (!narrow.matches && !touch.matches) return;
        if (records.some(record => record.type === "attributes" && record.target.contains(seat)) ||
            (dockFrame && !seat?.querySelector("[data-composer-stats]")) || (seat && !seat.isConnected) || (header && !header.isConnected) || records.some(record =>
            Array.from(record.addedNodes).some(node => node.nodeType === 1 &&
                (node.matches('[data-composer-seat], [data-composer-stats], header') || node.querySelector('[data-composer-seat], [data-composer-stats], ' + TAVERN_HEADER_SELECTOR))))) schedule();
    }) : null;
    mutations?.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-phase"] });
    const nativeGeometry = typeof view.MutationObserver === "function" ? new view.MutationObserver(schedule) : null;
    nativeGeometry?.observe(html, { attributes: true, attributeFilter: ["data-dsh-host-edge-to-edge", "data-dsh-host-keyboard"] });
    for (const name of ["resize", "orientationchange", "pageshow"]) view.addEventListener(name, schedule);
    for (const name of ["focusin", "focusout"]) doc.addEventListener(name, schedule);
    // 原生全屏切换可能只改变安全区样式，不触发窗口 resize；及时重算顶栏与浮层锚点。
    for (const name of ["fullscreenchange", "webkitfullscreenchange"]) doc.addEventListener(name, schedule);
    vv?.addEventListener("resize", schedule);
    vv?.addEventListener("scroll", schedule);
    narrow.addEventListener("change", schedule);
    touch.addEventListener("change", schedule);
    sync();
    return function () {
        disposed = true;
        if (frame) view.cancelAnimationFrame(frame);
        observer?.disconnect();
        nativeGeometry?.disconnect();
        pinHarmonyFrame(null);
        compactHarmonyDock(false);
        mutations?.disconnect();
        for (const name of ["resize", "orientationchange", "pageshow"]) view.removeEventListener(name, schedule);
        for (const name of ["focusin", "focusout"]) doc.removeEventListener(name, schedule);
        for (const name of ["fullscreenchange", "webkitfullscreenchange"]) doc.removeEventListener(name, schedule);
        vv?.removeEventListener("resize", schedule);
        vv?.removeEventListener("scroll", schedule);
        narrow.removeEventListener("change", schedule);
        touch.removeEventListener("change", schedule);
        html.classList.remove("dsh-tavern-coarse-play", "dsh-tavern-viewport-pinned", "dsh-tavern-short-viewport", "dsh-tavern-seat-scroll");
        restore();
    };
}
