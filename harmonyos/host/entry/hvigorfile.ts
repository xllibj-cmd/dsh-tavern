// @ts-nocheck – Template file, only used when copied into a project directory
import { hapTasks, OhosPluginId } from '@ohos/hvigor-ohos-plugin';
import { hvigor } from '@ohos/hvigor';

export default {
  system: hapTasks,
  plugins: [{
    pluginId: 'dsh-preserve-unowned-payloads',
    apply(node) {
      hvigor.nodesEvaluated(() => {
        // Module context only: never inspect project signing configuration or
        // open/move/delete the user-preserved extra archives.
        const context = node.getContext(OhosPluginId.OHOS_HAP_PLUGIN);
        if (!context) throw new Error('HOST_RESOURCE_CONTEXT_MISSING');
        const profile = context.getBuildProfileOpt();
        profile.buildOption ??= {};
        profile.buildOption.resOptions ??= {};
        const previous = profile.buildOption.resOptions.ignoreResourcePattern || [];
        const preserved = [2, 3, 4, 5, 6].map(n => `**/runtime-payload ${n}.tar.gz`);
        profile.buildOption.resOptions.ignoreResourcePattern = [...new Set([...previous, ...preserved])];
        context.setBuildProfileOpt(profile);
      });
    }
  }],
};
