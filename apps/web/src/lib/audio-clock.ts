/**
 * A position in audio as a clock reading: `75.4` seconds reads `1:15`.
 */
export function audioClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}
