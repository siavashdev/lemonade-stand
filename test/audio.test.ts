import { describe, expect, it } from 'vitest'
import { bytesToBase64, encodeWav } from '../src/ui/audio'

describe('shared voice encoding', () => {
  it('writes a 16 kHz mono PCM WAV and base64-encodes it', () => {
    const wav = encodeWav(new Float32Array([0, 1, -1]), 16000)
    const view = new DataView(wav.buffer)
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe('RIFF')
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe('WAVE')
    expect(view.getUint32(24, true)).toBe(16000)
    expect(view.getUint16(22, true)).toBe(1)
    expect(view.getUint16(34, true)).toBe(16)
    expect(view.getInt16(46, true)).toBe(32767)
    expect(view.getInt16(48, true)).toBe(-32768)
    expect(bytesToBase64(wav)).toBe(Buffer.from(wav).toString('base64'))
  })
})
