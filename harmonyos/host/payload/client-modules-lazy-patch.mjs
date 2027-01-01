/** Candidate-only optimization for the pinned client registry. Never remove .map or typert files. */
import { createHash } from 'node:crypto';

export const PATCH_VERSION = 'client-modules-lazy-map-v1';
export const BASELINE_SHA256 = '4a44f8cf7b61a26a1e6d9c829f60b405d5a0e0886e5e148175164b1129006d18';
const digest = (value) => createHash('sha256').update(value).digest('hex');

// Preserve the eager implementation as the map oracle. The getter closes over
// detached records so a late request for the previous graph cannot see HMR bytes.
const lazyCombo = `/** DSH_OHOS_CLIENT_MODULES_LAZY_MAP_V1: immutable generation snapshot. */
function buildCombo(records, revision) {
	const snapshot = records.map((record) => ({ ...record, entry: { ...record.entry } }));
	const source = snapshot.map((record) => comboSource(record).source + ";\\n").join("");
	// Version the hash domain: URLs must never alias the eager map-hash scheme.
	// Raw map bytes cover map-only rebuilds without serializing indexed maps.
	const rev = revision ?? framedHash("combo-lazy-map-v1", snapshot.flatMap((record) => [record.bundle, record.sourceMap?.body ?? Buffer.alloc(0)]));
	const entries = snapshot.map((record) => record.entry.id);
	const url = comboUrl(entries, rev);
	const sourceMapUrl = comboUrl(entries, rev, true);
	let sourceMap;
	return {
		url, rev, entries, sourceMapUrl,
		script: comboScript(source, sourceMapUrl),
		get sourceMap() {
			return sourceMap ??= buildComboEager(snapshot, rev).sourceMap;
		}
	};
}
`;

export function patchClientModules(input) {
  const beforeSha256 = digest(input);
  if (beforeSha256 !== BASELINE_SHA256) throw new Error(`${PATCH_VERSION}: baseline SHA256 mismatch`);
  let code = input;
  function replaceOnce(before, after) {
    if (code.split(before).length !== 2) throw new Error(`${PATCH_VERSION}: sentinel missing or duplicated`);
    code = code.replace(before, after);
  }
  replaceOnce('function buildCombo(records, revision) {', 'function buildComboEager(records, revision) {');
  replaceOnce(
    '/** Add initial-load scheduling metadata to a combo artifact. */',
    lazyCombo + '/** Add initial-load scheduling metadata to a combo artifact. */',
  );
  // Spreading the artifact would eagerly evaluate the getter. Keep its descriptor.
  replaceOnce(
    '\t\t...artifact,\n\t\tdescriptor:',
    '\t\turl: artifact.url,\n\t\trev: artifact.rev,\n\t\tentries: artifact.entries,\n\t\tscript: artifact.script,\n\t\tsourceMapUrl: artifact.sourceMapUrl,\n\t\tget sourceMap() { return artifact.sourceMap; },\n\t\tdescriptor:',
  );
  for (const table of ['batchResponses', 'responses']) {
    replaceOnce(
      `${table}.set(artifact.sourceMapUrl, {\n\t\t\t\tbody: artifact.sourceMap,`,
      `${table}.set(artifact.sourceMapUrl, {\n\t\t\t\tget body() { return artifact.sourceMap; },`,
    );
  }
  return { code, audit: { version: PATCH_VERSION, beforeSha256, afterSha256: digest(code) } };
}
