import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import { noop } from '@ocavue/utils'
import { errorMessage } from '@reflect/core'
import { PodcastSpeechConsentDialog } from '@/components/podcast-speech-consent-dialog.tsx'
import { toast } from '@/components/ui/toast.tsx'
import { useGraphInfo } from '@/providers/graph-provider.tsx'
import { useAppServices, useCoreServices } from '@/services/services-provider.tsx'

/**
 * How far the loaded audio has played.
 */
export interface PodcastProgress {
  /**
   * Seconds played so far.
   */
  readonly position: number
  /**
   * The audio's length in seconds; 0 until the element knows it.
   */
  readonly duration: number
}

/**
 * The one podcast player of a graph window: it makes, plays and deletes a
 * note's cached episode.
 */
export interface PodcastPlayer {
  /**
   * Whether this build makes and plays note podcasts (the macOS desktop app).
   */
  readonly available: boolean
  /**
   * The note whose audio is loaded, or `null`.
   */
  readonly path: string | null
  readonly playing: boolean
  /**
   * The playback speed; 1 is normal.
   */
  readonly rate: number
  /**
   * Make the note's audio without playing it. A failure shows as a toast.
   */
  readonly generate: (path: string) => void
  /**
   * Make the note's audio again, then play it.
   */
  readonly regenerate: (path: string) => void
  /**
   * Delete the note's audio, stopping it first when it is the one loaded.
   */
  readonly remove: (path: string) => void
  /**
   * Play the note's audio, or pause it when it is the one playing. A note
   * with no audio yet gets it generated first, then plays.
   */
  readonly listen: (path: string) => void
  /**
   * Move the note's audio to `seconds`, loading it first when it is not the
   * one loaded. Nothing happens for a note with no audio.
   */
  readonly seek: (path: string, seconds: number) => void
  readonly setRate: (rate: number) => void
  /**
   * The progress of the loaded audio, as a store: it changes several times a
   * second while playing, so only the progress display subscribes.
   */
  readonly subscribeProgress: (listener: () => void) => () => void
  readonly getProgress: () => PodcastProgress
}

const NO_PROGRESS: PodcastProgress = { position: 0, duration: 0 }

const UNAVAILABLE: PodcastPlayer = {
  available: false,
  path: null,
  playing: false,
  rate: 1,
  generate: noop,
  regenerate: noop,
  remove: noop,
  listen: noop,
  seek: noop,
  setRate: noop,
  subscribeProgress: () => noop,
  getProgress: () => NO_PROGRESS,
}

const PodcastPlayerContext = createContext<PodcastPlayer>(UNAVAILABLE)

function isAbort(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === 'AbortError'
}

/**
 * WebKit refuses `play()` when it no longer counts the click that asked for
 * it as recent. The audio stays loaded, so the next click plays it.
 */
function isAutoplayRefusal(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === 'NotAllowedError'
}

function report(title: string, cause: unknown): void {
  if (isAbort(cause) || isAutoplayRefusal(cause)) {
    return
  }
  toast.add({ title, description: errorMessage(cause), type: 'error' })
}

interface PodcastPlayerProviderProps {
  children: ReactNode
}

/**
 * Owns the audio element, so playback survives moving between notes. In the
 * main window it also clears expired audio when a graph opens. Everything is
 * inert off macOS.
 */
export function PodcastPlayerProvider({ children }: PodcastPlayerProviderProps): ReactElement {
  const { podcasts, noteMove, platform, logger } = useCoreServices()
  const { window: appWindow } = useAppServices()
  const graph = useGraphInfo()
  const available = platform.isMacosDesktop
  const generation = graph?.generation ?? null

  const audioRef = useRef<HTMLAudioElement | null>(null)
  const urlRef = useRef<string | null>(null)
  // The latest ask wins: a generation that finishes after the user asked for
  // another note must not interrupt what they are listening to.
  const askRef = useRef(0)
  const loadedRef = useRef<string | null>(null)
  const rateRef = useRef(1)
  const progressRef = useRef<PodcastProgress>(NO_PROGRESS)
  const progressListenersRef = useRef(new Set<() => void>())
  const [path, setPath] = useState<string | null>(null)
  const [playing, setPlaying] = useState(false)
  const [rate, setRate] = useState(1)

  // The main window alone clears the cache: a note window opening must not
  // take what the main window is in the middle of writing for a leftover.
  const sweeps = available && appWindow.isMainWindow()
  useEffect(() => {
    if (!sweeps || generation === null) {
      return
    }
    podcasts.sweep().catch((cause: unknown) => {
      logger.warn('podcast: clearing expired audio failed:', errorMessage(cause))
    })
  }, [sweeps, generation, logger, podcasts])

  // A renamed note keeps its audio, and stays the one loaded.
  useEffect(() => {
    if (!available) {
      return
    }
    return noteMove.onMoved((from, to) => {
      if (loadedRef.current === from) {
        loadedRef.current = to
        setPath(to)
      }
      podcasts.move(from, to).catch((cause: unknown) => {
        logger.warn('podcast: the audio did not follow its note:', errorMessage(cause))
      })
    })
  }, [available, logger, noteMove, podcasts])

  const publishProgress = useCallback((): void => {
    const audio = audioRef.current
    const duration = audio === null || !Number.isFinite(audio.duration) ? 0 : audio.duration
    const next = audio === null ? NO_PROGRESS : { position: audio.currentTime, duration }
    const current = progressRef.current
    if (next.position === current.position && next.duration === current.duration) {
      return
    }
    progressRef.current = next
    for (const listener of progressListenersRef.current) {
      listener()
    }
  }, [])

  const unload = useCallback((): void => {
    const audio = audioRef.current
    if (audio !== null) {
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
    }
    if (urlRef.current !== null) {
      URL.revokeObjectURL(urlRef.current)
      urlRef.current = null
    }
    loadedRef.current = null
    setPath(null)
    publishProgress()
  }, [publishProgress])

  useEffect(() => {
    return () => {
      askRef.current += 1
      // Nothing is loaded any more, so no load that is still waiting may
      // take itself for remade audio of the loaded note.
      loadedRef.current = null
      audioRef.current?.pause()
      audioRef.current = null
      if (urlRef.current !== null) {
        URL.revokeObjectURL(urlRef.current)
        urlRef.current = null
      }
    }
  }, [])

  const element = useCallback((): HTMLAudioElement => {
    if (audioRef.current === null) {
      const audio = new Audio()
      audio.addEventListener('play', () => setPlaying(true))
      audio.addEventListener('pause', () => setPlaying(false))
      audio.addEventListener('ended', () => setPlaying(false))
      for (const event of ['timeupdate', 'durationchange', 'seeked', 'ended', 'emptied']) {
        audio.addEventListener(event, publishProgress)
      }
      audioRef.current = audio
    }
    return audioRef.current
  }, [publishProgress])

  /**
   * Load the note's cached audio into the element (generating it first when
   * `make` allows and there is none). Resolves with the element when the
   * audio should now play or be moved, and with `null` when there is no
   * audio, when a later ask superseded this one, or when remade audio
   * replaced audio the user had paused meanwhile.
   */
  const load = useCallback(
    async (
      target: string,
      make: 'never' | 'missing' | 'always',
    ): Promise<HTMLAudioElement | null> => {
      const ask = (askRef.current += 1)
      // Where the note is. A rename while its audio is being made moves it,
      // and the episode that comes back says where to.
      let at = target
      let bytes = make === 'always' ? null : await podcasts.audio(target)
      if (bytes === null && make !== 'never') {
        at = (await podcasts.generate(target)).path
        bytes = await podcasts.audio(at)
      }
      if (bytes === null) {
        return null
      }
      // The latest ask wins, so audio made for one note never interrupts what
      // the user chose since. Remade audio for the note that is loaded is the
      // exception: it is that note's newer audio, and always replaces it.
      const superseded = ask !== askRef.current
      if (superseded && !(make === 'always' && loadedRef.current === at)) {
        return null
      }
      const audio = element()
      // Whatever the user did while waiting stands: remade audio that arrives
      // late goes on playing only if the old audio was playing.
      const plays = !superseded || !audio.paused
      audio.pause()
      if (urlRef.current !== null) {
        URL.revokeObjectURL(urlRef.current)
      }
      urlRef.current = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }))
      audio.src = urlRef.current
      // A new source resets the speed to the element's default.
      audio.defaultPlaybackRate = rateRef.current
      audio.playbackRate = rateRef.current
      loadedRef.current = at
      setPath(at)
      publishProgress()
      return plays ? audio : null
    },
    [element, podcasts, publishProgress],
  )

  const play = useCallback(
    async (target: string, make: 'missing' | 'always'): Promise<void> => {
      try {
        const audio = await load(target, make)
        await audio?.play()
      } catch (cause) {
        report('Could not play this note', cause)
      }
    },
    [load],
  )

  const listen = useCallback(
    (target: string): void => {
      const audio = audioRef.current
      if (audio !== null && loadedRef.current === target) {
        // Playing or pausing is a choice of its own: an earlier ask still
        // waiting on audio must not undo it when that audio arrives.
        askRef.current += 1
        if (audio.paused) {
          audio.play().catch(noop)
        } else {
          audio.pause()
        }
        return
      }
      void play(target, 'missing')
    },
    [play],
  )

  const regenerate = useCallback(
    (target: string): void => {
      void play(target, 'always')
    },
    [play],
  )

  const generate = useCallback(
    (target: string): void => {
      podcasts.generate(target).catch((cause: unknown) => {
        report('Could not make this note’s audio', cause)
      })
    },
    [podcasts],
  )

  const remove = useCallback(
    (target: string): void => {
      if (loadedRef.current === target) {
        askRef.current += 1
        unload()
      }
      podcasts.remove(target).catch((cause: unknown) => {
        report('Could not delete this note’s audio', cause)
      })
    },
    [podcasts, unload],
  )

  const seek = useCallback(
    (target: string, seconds: number): void => {
      const audio = audioRef.current
      if (audio !== null && loadedRef.current === target) {
        audio.currentTime = seconds
        return
      }
      load(target, 'never').then(
        (loaded) => {
          if (loaded !== null) {
            loaded.currentTime = seconds
          }
        },
        (cause: unknown) => {
          report('Could not play this note', cause)
        },
      )
    },
    [load],
  )

  const changeRate = useCallback((next: number): void => {
    rateRef.current = next
    setRate(next)
    const audio = audioRef.current
    if (audio !== null) {
      audio.defaultPlaybackRate = next
      audio.playbackRate = next
    }
  }, [])

  const subscribeProgress = useCallback((listener: () => void): (() => void) => {
    const listeners = progressListenersRef.current
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }, [])
  const getProgress = useCallback((): PodcastProgress => progressRef.current, [])

  const value = useMemo<PodcastPlayer>(() => {
    if (!available) {
      return UNAVAILABLE
    }
    return {
      available,
      path,
      playing,
      rate,
      generate,
      regenerate,
      remove,
      listen,
      seek,
      setRate: changeRate,
      subscribeProgress,
      getProgress,
    }
  }, [
    available,
    path,
    playing,
    rate,
    generate,
    regenerate,
    remove,
    listen,
    seek,
    changeRate,
    subscribeProgress,
    getProgress,
  ])
  return (
    <PodcastPlayerContext value={value}>
      {children}
      {available ? <PodcastSpeechConsentDialog /> : null}
    </PodcastPlayerContext>
  )
}

/**
 * The graph window's podcast player; inert outside a
 * {@link PodcastPlayerProvider} and off macOS.
 */
export function usePodcastPlayer(): PodcastPlayer {
  return use(PodcastPlayerContext)
}
