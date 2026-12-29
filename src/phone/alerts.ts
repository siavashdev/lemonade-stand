export async function requestAlerts(): Promise<NotificationPermission> {
  if (!('Notification' in window)) throw new Error('This browser does not support notifications.')
  return Notification.requestPermission()
}

export async function notify(title: string, body: string): Promise<void> {
  if (!('Notification' in window) || Notification.permission !== 'granted') return
  const registration = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : undefined
  if (registration?.showNotification) await registration.showNotification(title, { body, icon: '/icon.png', tag: 'lemonade-stand' })
  else new Notification(title, { body, icon: '/icon.png', tag: 'lemonade-stand' })
}

export function sound(): void {
  const AudioCtx = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!AudioCtx) throw new Error('This browser cannot play alert sounds.')
  const ctx = new AudioCtx()
  const oscillator = ctx.createOscillator()
  const gain = ctx.createGain()
  oscillator.connect(gain)
  gain.connect(ctx.destination)
  gain.gain.value = .08
  oscillator.frequency.value = 660
  oscillator.start()
  oscillator.stop(ctx.currentTime + .12)
  oscillator.onended = () => { void ctx.close() }
  navigator.vibrate?.([80, 40, 80])
}

export async function wakeScreen(): Promise<WakeLockSentinel | undefined> {
  if (!('wakeLock' in navigator)) throw new Error('This browser cannot keep the screen on. On iPhone, use iOS 18.4+ and add the app to Home Screen.')
  return navigator.wakeLock.request('screen')
}
