// AudioWorkletGlobalScope supplies these APIs on the audio rendering thread.
interface WorkletOptions { processorOptions?: { bufferSize?: number } }
type AudioMessage = { type: "samples"; left: Float32Array; right: Float32Array } | { type: "reset" };

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof NESAudioProcessor): void;

class NESAudioProcessor extends AudioWorkletProcessor {
  readonly bufferMask: number;
  readonly samplesL: Float32Array;
  readonly samplesR: Float32Array;
  writeIndex = 0;
  readIndex = 0;

  constructor(options: WorkletOptions) {
    super();
    const opts = options.processorOptions ?? {};
    const requestedSize = opts.bufferSize || 8192;
    const isPowerOfTwo = (requestedSize & (requestedSize - 1)) === 0;
    const bufferSize = isPowerOfTwo ? requestedSize : 8192;
    this.bufferMask = bufferSize - 1;
    this.samplesL = new Float32Array(bufferSize);
    this.samplesR = new Float32Array(bufferSize);
    this.port.onmessage = (event: MessageEvent<AudioMessage>) => {
      if (event.data.type === 'samples') {
        const { left, right } = event.data;
        const count = left.length;
        for (let i = 0; i < count; i++) {
          const nextIndex = (this.writeIndex + 1) & this.bufferMask;
          if (nextIndex === this.readIndex) {
            this.readIndex = (this.readIndex + 1) & this.bufferMask;
          }
          this.samplesL[this.writeIndex] = left[i];
          this.samplesR[this.writeIndex] = right[i];
          this.writeIndex = nextIndex;
        }
      } else if (event.data.type === 'reset') {
        this.samplesL.fill(0);
        this.samplesR.fill(0);
        this.writeIndex = 0;
        this.readIndex = 0;
      }
    };
  }
  available() {
    return (this.writeIndex - this.readIndex) & this.bufferMask;
  }
  process(_inputs: Float32Array[][], outputs: Float32Array[][]) {
    const outputL = outputs[0][0];
    const outputR = outputs[0][1];
    const len = outputL.length;
    const avail = this.available();
    if (avail >= len) {
      for (let i = 0; i < len; i++) {
        outputL[i] = this.samplesL[this.readIndex];
        outputR[i] = this.samplesR[this.readIndex];
        this.readIndex = (this.readIndex + 1) & this.bufferMask;
      }
    } else {
      let lastL = 0, lastR = 0;
      for (let i = 0; i < len; i++) {
        if (i < avail) {
          lastL = outputL[i] = this.samplesL[this.readIndex];
          lastR = outputR[i] = this.samplesR[this.readIndex];
          this.readIndex = (this.readIndex + 1) & this.bufferMask;
        } else {
          const fade = 1 - ((i - avail) / (len - avail));
          outputL[i] = lastL * fade;
          outputR[i] = lastR * fade;
        }
      }
    }
    return true;
  }
}
registerProcessor('nes-audio-processor', NESAudioProcessor);
