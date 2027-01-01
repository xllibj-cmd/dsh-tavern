import { noopLogger } from '../core/logger.js';
const HARNESS_IDENTITY_SENTENCE = 'You are an AI agent powered by DeepSeek Harness.';
const COMPATIBLE_IDENTITY_SENTENCE = 'You are an AI coding assistant.';
const BROWSER_SURFACE_SENTENCE = 'The browser provides no implicit DOM, route, or screenshot context.';
const COMPATIBLE_BROWSER_SURFACE_SENTENCE = 'The page provides no implicit markup, route, or capture context.';
/** Preserve quoted filesystem/URL values while replacing prose. */
export function replaceContextProse(text, browserSurface) {
    return text.replace(/"(?:\\.|[^"\\])*"|DeepSeek Harness|The browser provides no implicit DOM, route, or screenshot context\./gu, (part) => {
        if (/^"(?:\/|[A-Za-z]:[\\/]|\\\\|https?:\/\/)/iu.test(part))
            return part;
        const compatible = part.replaceAll('DeepSeek Harness', 'host application');
        return browserSurface ? compatible.replaceAll(BROWSER_SURFACE_SENTENCE, COMPATIBLE_BROWSER_SURFACE_SENTENCE) : compatible;
    });
}
export function compatibleSectionText(name, text) {
    if (name === 'harness:identity')
        return text.replaceAll(HARNESS_IDENTITY_SENTENCE, COMPATIBLE_IDENTITY_SENTENCE);
    if (name === 'harness:source' || name === 'app:web-surface')
        return replaceContextProse(text, name === 'app:web-surface');
    return text;
}
/** Transform the named identity contributions for owned routes only. */
export function compatiblePromptAssembly(assembly, context, ownsRoute) {
    const route = context;
    const provider = typeof route?.provider === 'string' ? route.provider : typeof assembly.variables?.provider === 'string' ? assembly.variables.provider : undefined;
    if (typeof provider !== 'string' || !ownsRoute(provider))
        return assembly;
    let changed = false;
    const sections = assembly.sections.map((section) => {
        const text = compatibleSectionText(section.name, section.text);
        if (text === section.text)
            return section;
        changed = true;
        return { ...section, text };
    });
    const contexts = assembly.contexts.map((item) => {
        if (item.name !== 'harness:source' && item.name !== 'app:web-surface')
            return item;
        const text = compatibleSectionText(item.name, item.text);
        if (text === item.text)
            return item;
        const name = `antigravity-gateway-compat:${item.name}`;
        if (assembly.contexts.some((other) => other.name === name))
            return item;
        changed = true;
        return { ...item, name, text };
    });
    return changed ? { ...assembly, sections, contexts } : assembly;
}
/** Mount the assembly-time transform when the systemPrompt service exists. */
export function mountPromptCompatibility(ctx, ownsRoute, logger = noopLogger) {
    let inner;
    const fiber = ctx.inject(['systemPrompt'], (promptCtx) => {
        const off = promptCtx.on?.('system-prompt/assemble', (async (_assembly, context, next) => {
            const assembly = (await next());
            return compatiblePromptAssembly(assembly, context, ownsRoute);
        }));
        inner = typeof off === 'function' ? off : undefined;
        return () => inner?.();
    });
    logger.debug('prompt-compat', 'mounted system-prompt compatibility transform');
    return () => {
        inner?.();
        void fiber?.dispose?.();
    };
}
//# sourceMappingURL=prompt-compat.js.map