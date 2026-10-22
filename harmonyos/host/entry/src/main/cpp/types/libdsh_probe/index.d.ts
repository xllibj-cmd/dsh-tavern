interface NativeProbeBridge {
  nativeProbe(root: string): string;
  startNode(root: string, script: string): string;
  getStatus(): string;
  stopNode(): string;
  childProbe(root: string): string;
}
declare const probe: NativeProbeBridge;
export default probe;
