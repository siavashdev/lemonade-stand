import type { JSX, SVGProps } from 'react'

// Local copies of a few Heroicons (https://heroicons.com), MIT licensed by
// Tailwind Labs. Vendored here so the app has no runtime icon dependency and
// works fully offline. These are the 24×24 "outline" variants; they inherit
// the surrounding text colour via `stroke="currentColor"`.

type IconProps = SVGProps<SVGSVGElement>

function Icon({ children, ...props }: IconProps & { children: JSX.Element }): JSX.Element {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      width="1em"
      height="1em"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  )
}

// book-open , recipes (saved procedures)
export function BookOpenIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M12 6.04c-1.6-1.2-3.7-1.8-6-1.8-1 0-1.9.1-2.8.3-.5.1-.9.6-.9 1.1v11.6c0 .7.7 1.2 1.4 1 .8-.2 1.5-.3 2.3-.3 2.3 0 4.4.6 6 1.8m0-13.7c1.6-1.2 3.7-1.8 6-1.8 1 0 1.9.1 2.8.3.5.1.9.6.9 1.1v11.6c0 .7-.7 1.2-1.4 1-.8-.2-1.5-.3-2.3-.3-2.3 0-4.4.6-6 1.8m0-13.7V19.74" />
    </Icon>
  )
}

export function InboxIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M3 13.5 6.3 5.8A1.5 1.5 0 0 1 7.7 5h8.6a1.5 1.5 0 0 1 1.4.8l3.3 7.7m-18 0V18a1.5 1.5 0 0 0 1.5 1.5h15A1.5 1.5 0 0 0 21 18v-4.5m-18 0h5.5l1.5 2h4l1.5-2H21" />
    </Icon>
  )
}

export function CopyIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M8 8V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-3M5 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2Z" />
    </Icon>
  )
}

export function BranchIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M9 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm0 14a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM19 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM7 7v10m10-10a5 5 0 0 1-5 5 5 5 0 0 0-5 5" />
    </Icon>
  )
}

export function ArrowPathIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M20 4v5h-5m5 0A8 8 0 0 0 5 8M4 20v-5h5m-5 0a8 8 0 0 0 15 1" />
    </Icon>
  )
}

// stop , halt an in-flight request (filled rounded square)
export function StopIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none" />
    </Icon>
  )
}

// speaker-wave , spoken replies on
export function SpeakerWaveIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <>
        <path d="M19.114 5.636a9 9 0 0 1 0 12.728M16.463 8.288a5.25 5.25 0 0 1 0 7.424" />
        <path d="M6.75 8.25l4.72-4.72a.75.75 0 0 1 1.28.53v15.88a.75.75 0 0 1-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.009 9.009 0 0 1 2.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75Z" />
      </>
    </Icon>
  )
}

// speaker with pause bars , shown while a spoken reply is playing; clicking it
// stops the speech. Keeps the speaker body but replaces the sound waves with
// pause bars so it reads as "halt the voice" (distinct from the send-stop icon).
export function StopSpeakingIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <>
        <path d="M6.75 8.25l4.72-4.72a.75.75 0 0 1 1.28.53v15.88a.75.75 0 0 1-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.009 9.009 0 0 1 2.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75Z" />
        <path d="M16.5 9v6M20 9v6" />
      </>
    </Icon>
  )
}

// speaker-x-mark , spoken replies off
export function SpeakerXMarkIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <>
        <path d="M17.25 9.75 19.5 12m0 0 2.25 2.25M19.5 12l2.25-2.25M19.5 12l-2.25 2.25" />
        <path d="M6.75 8.25l4.72-4.72a.75.75 0 0 1 1.28.53v15.88a.75.75 0 0 1-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.009 9.009 0 0 1 2.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75Z" />
      </>
    </Icon>
  )
}

// cpu-chip , model selector
export function CpuChipIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M8.25 3v1.5M4.5 8.25H3m18 0h-1.5M4.5 12H3m18 0h-1.5m-15 3.75H3m18 0h-1.5M8.25 19.5V21M12 3v1.5m0 15V21m3.75-18v1.5m0 15V21m-9-1.5h10.5a2.25 2.25 0 0 0 2.25-2.25V6.75a2.25 2.25 0 0 0-2.25-2.25H6.75A2.25 2.25 0 0 0 4.5 6.75v10.5a2.25 2.25 0 0 0 2.25 2.25Zm.75-12h9v9h-9v-9Z" />
    </Icon>
  )
}

// archive-box , the Pantry
export function ArchiveBoxIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="m20.25 7.5-.625 10.632a2.25 2.25 0 0 1-2.247 2.118H6.622a2.25 2.25 0 0 1-2.247-2.118L3.75 7.5M10 11.25h4M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125Z" />
    </Icon>
  )
}

// beaker , a Pitcher (scheduled task), poured fresh on a timer
export function PitcherIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M9.75 3.104v5.714a2.25 2.25 0 0 1-.659 1.591L5 14.5M9.75 3.104c-.251.023-.501.05-.75.082m.75-.082a24.301 24.301 0 0 1 4.5 0m0 0v5.714c0 .597.237 1.17.659 1.591L19.8 15.3M14.25 3.104c.251.023.501.05.75.082M19.8 15.3l-1.57.393A9.065 9.065 0 0 1 12 15a9.065 9.065 0 0 0-6.23-.693L5 14.5m14.8.8 1.402 1.402c1.232 1.232.65 3.318-1.067 3.611A48.309 48.309 0 0 1 12 21c-2.773 0-5.491-.235-8.135-.687-1.718-.293-2.3-2.379-1.067-3.61L5 14.5" />
    </Icon>
  )
}

// The "LS" monogram and awning from resources/icon.svg (not a Heroicon). The
// class names let styles.css draw the letters while the agent works.
export function MonogramIcon(props: IconProps): JSX.Element {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="13 22 38 34"
      fill="none"
      strokeWidth={5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path className="monogram-awning" d="M17 25H47" strokeWidth={4} />
      <g className="monogram-letters">
        <path className="monogram-l" pathLength={100} d="M20 31V50H31" />
        <path className="monogram-s" pathLength={100} d="M46 35C46 31 36 31 36 36C36 40 46 40 46 45C46 50 36 50 36 46" />
      </g>
    </svg>
  )
}

// microphone , dictate a message with the mic
export function MicrophoneIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M12 18.75a6 6 0 0 0 6-6v-1.5m-6 7.5a6 6 0 0 1-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 0 1-3-3V4.5a3 3 0 1 1 6 0v8.25a3 3 0 0 1-3 3Z" />
    </Icon>
  )
}

// clock , the conversation history sidebar
export function ClockIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M12 6v6h4.5m4.5 0a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />
    </Icon>
  )
}

// light-bulb , the model's chain-of-thought ("thinking"/reasoning) block
export function LightBulbIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M12 18v-5.25m0 0a6.01 6.01 0 0 0 1.5-.189m-1.5.189a6.01 6.01 0 0 1-1.5-.189m3.75 7.478a12.06 12.06 0 0 1-4.5 0m3.75 2.383a14.406 14.406 0 0 1-3 0M14.25 18v-.192c0-.983.658-1.823 1.508-2.316a7.5 7.5 0 1 0-7.517 0c.85.493 1.509 1.333 1.509 2.316V18" />
    </Icon>
  )
}

// sun , light theme
export function SunIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M12 3v2.25m6.364.386-1.591 1.591M21 12h-2.25m-.386 6.364-1.591-1.591M12 21v-2.25m-6.364-.386 1.591-1.591M3 12h2.25m.386-6.364 1.591 1.591M12 8.25a3.75 3.75 0 1 0 0 7.5 3.75 3.75 0 0 0 0-7.5Z" />
    </Icon>
  )
}

// moon , dark theme
export function MoonIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M21.752 15.002A9.718 9.718 0 0 1 18 15.75c-5.385 0-9.75-4.365-9.75-9.75 0-1.33.266-2.597.748-3.752A9.753 9.753 0 0 0 3 12c0 5.385 4.365 9.75 9.75 9.75a9.753 9.753 0 0 0 9.002-6.748Z" />
    </Icon>
  )
}

// arrow-down-tray , download a model to the server
export function ArrowDownTrayIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3" />
    </Icon>
  )
}

export function ArrowUpTrayIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M7.5 9 12 4.5m0 0L16.5 9M12 4.5v12" />
    </Icon>
  )
}

// trash , delete a saved conversation
export function TrashIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" />
    </Icon>
  )
}

// shield-check , Manual permissions (the default approval guard is on)
export function ShieldCheckIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M9 12.75 11.25 15 15 9.75m-3-7.036A11.959 11.959 0 0 1 3.598 6 11.99 11.99 0 0 0 3 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285Z" />
    </Icon>
  )
}

// shield-exclamation , the "Ask once per tool" permission mode
export function ShieldExclamationIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M12 9v3.75m0-10.036A11.959 11.959 0 0 1 3.598 6 11.99 11.99 0 0 0 3 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285ZM12 15.75h.008v.008H12v-.008Z" />
    </Icon>
  )
}

// exclamation-triangle , warning marker for the "Allow all" permission mode
export function ExclamationTriangleIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z" />
    </Icon>
  )
}

// chevron-up , dropdown affordance for popovers that open upward
export function ChevronUpIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="m4.5 15.75 7.5-7.5 7.5 7.5" />
    </Icon>
  )
}

// server , the Lemonade server's logs
export function ServerIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M21.75 17.25v-.228a4.5 4.5 0 0 0-.12-1.03l-2.268-9.64a3.375 3.375 0 0 0-3.285-2.602H7.923a3.375 3.375 0 0 0-3.285 2.602l-2.268 9.64a4.5 4.5 0 0 0-.12 1.03v.228m19.5 0a3 3 0 0 1-3 3H5.25a3 3 0 0 1-3-3m19.5 0a3 3 0 0 0-3-3H5.25a3 3 0 0 0-3 3m16.5 0h.008v.008h-.008v-.008Zm-3 0h.008v.008h-.008v-.008Z" />
    </Icon>
  )
}

// arrow-top-right-on-square , pop a panel out into its own window
export function PopOutIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M13.5 6H5.25A2.25 2.25 0 0 0 3 8.25v10.5A2.25 2.25 0 0 0 5.25 21h10.5A2.25 2.25 0 0 0 18 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25" />
    </Icon>
  )
}

// chart-bar , the resource and inference monitor
export function ChartBarIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M3 13.125C3 12.504 3.504 12 4.125 12h2.25c.621 0 1.125.504 1.125 1.125v6.75C7.5 20.496 6.996 21 6.375 21h-2.25A1.125 1.125 0 0 1 3 19.875v-6.75ZM9.75 8.625c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125v11.25c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 0 1-1.125-1.125V8.625ZM16.5 4.125c0-.621.504-1.125 1.125-1.125h2.25C20.496 3 21 3.504 21 4.125v15.75c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 0 1-1.125-1.125V4.125Z" />
    </Icon>
  )
}

// document-text , the app's own logs
export function DocumentTextIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M19.5 14.25v-2.625a3.375 3.375 0 0 0-3.375-3.375h-1.5A1.125 1.125 0 0 1 13.5 7.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 0 0-9-9Z" />
    </Icon>
  )
}

// document-plus , create a napkin artifact
export function DocumentPlusIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M13.5 2.25H6.75A2.25 2.25 0 0 0 4.5 4.5v15A2.25 2.25 0 0 0 6.75 21h6.75M13.5 2.25v5.25a2.25 2.25 0 0 0 2.25 2.25H21M13.5 2.25l7.5 7.5m-12 3.75h3m-3 3h3m5.25-1.5v6m3-3h-6" />
    </Icon>
  )
}

export function PaperClipIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="m18.375 12.739-5.683 5.683a4.5 4.5 0 0 1-6.364-6.364l7.955-7.955a3 3 0 0 1 4.243 4.243l-7.956 7.955a1.5 1.5 0 0 1-2.121-2.121l7.425-7.425" />
    </Icon>
  )
}

export function FolderOpenIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M3 9.75V6.375c0-.621.504-1.125 1.125-1.125h5.69c.3 0 .585.119.796.33l1.06 1.06c.211.211.497.33.796.33h7.408c.621 0 1.125.504 1.125 1.125v1.655M3 9.75h18l-1.49 7.45a2.25 2.25 0 0 1-2.207 1.8H6.697a2.25 2.25 0 0 1-2.207-1.8L3 9.75Z" />
    </Icon>
  )
}

export function PauseIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M9 5.25v13.5m6-13.5v13.5" />
    </Icon>
  )
}

export function PlayIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M7.5 4.5v15L19.5 12 7.5 4.5Z" />
    </Icon>
  )
}

export function CompassIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <>
        <path d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z" />
        <path d="m15.75 8.25-2.25 5.25-5.25 2.25 2.25-5.25 5.25-2.25Z" />
      </>
    </Icon>
  )
}

export function ChecklistIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="m3 5.5 1.5 1.5L7 4.5M10 6h11M3 11.5 4.5 13 7 10.5M10 12h11M3 17.5 4.5 19 7 16.5M10 18h11" />
    </Icon>
  )
}

// arrow-up , send a message
export function ArrowUpIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M5 11l7-7 7 7M12 4v16" />
    </Icon>
  )
}

export function ArrowDownIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M19.5 13.5 12 21m0 0-7.5-7.5M12 21V3" />
    </Icon>
  )
}

export function DevicePhoneMobileIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M10.5 1.5H8.25A2.25 2.25 0 0 0 6 3.75v16.5a2.25 2.25 0 0 0 2.25 2.25h7.5A2.25 2.25 0 0 0 18 20.25V3.75a2.25 2.25 0 0 0-2.25-2.25H13.5m-3 0V3h3V1.5m-3 0h3m-3 18.75h3" />
    </Icon>
  )
}

export function CameraIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <>
        <path d="M6.827 6.175A2.31 2.31 0 0 1 5.186 7.23c-.38.054-.757.112-1.134.175C2.999 7.58 2.25 8.507 2.25 9.574V18a2.25 2.25 0 0 0 2.25 2.25h15A2.25 2.25 0 0 0 21.75 18V9.574c0-1.067-.75-1.994-1.802-2.169a47.865 47.865 0 0 0-1.134-.175 2.31 2.31 0 0 1-1.64-1.055l-.822-1.316a2.192 2.192 0 0 0-1.736-1.039 48.774 48.774 0 0 0-5.232 0 2.192 2.192 0 0 0-1.736 1.039l-.821 1.316Z" />
        <path d="M16.5 12.75a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0ZM18.75 10.5h.008v.008h-.008V10.5Z" />
      </>
    </Icon>
  )
}

export function PencilSquareIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="m16.862 4.487 1.687-1.688a1.875 1.875 0 1 1 2.652 2.652L10.582 16.07a4.5 4.5 0 0 1-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 0 1 1.13-1.897l8.932-8.931Zm0 0L19.5 7.125M18 14v4.75A2.25 2.25 0 0 1 15.75 21H5.25A2.25 2.25 0 0 1 3 18.75V8.25A2.25 2.25 0 0 1 5.25 6H10" />
    </Icon>
  )
}

export function PinIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M8 3h8l-1 6 3 3v2h-5v6l-1 2-1-2v-6H6v-2l3-3-1-6Z" />
    </Icon>
  )
}

export function ArrowsPointingInIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M9 9V4.5M9 9H4.5M9 9 3.75 3.75M9 15v4.5M9 15H4.5M9 15l-5.25 5.25M15 9h4.5M15 9V4.5M15 9l5.25-5.25M15 15h4.5M15 15v4.5m0-4.5 5.25 5.25" />
    </Icon>
  )
}

export function Cog6ToothIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <>
        <path d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.325.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 0 1 1.37.49l1.296 2.247a1.125 1.125 0 0 1-.26 1.431l-1.003.827c-.293.241-.438.613-.43.992a7.723 7.723 0 0 1 0 .255c-.008.378.137.75.43.991l1.004.827c.424.35.534.955.26 1.43l-1.298 2.247a1.125 1.125 0 0 1-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.47 6.47 0 0 1-.22.128c-.331.183-.581.495-.644.869l-.213 1.281c-.09.543-.56.94-1.11.94h-2.594c-.55 0-1.019-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 0 1-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 0 1-1.369-.49l-1.297-2.247a1.125 1.125 0 0 1 .26-1.431l1.004-.827c.292-.24.437-.613.43-.991a6.932 6.932 0 0 1 0-.255c.007-.38-.138-.751-.43-.992l-1.004-.827a1.125 1.125 0 0 1-.26-1.43l1.297-2.247a1.125 1.125 0 0 1 1.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.086.22-.128.332-.183.582-.495.644-.869l.214-1.28Z" />
        <path d="M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z" />
      </>
    </Icon>
  )
}

export function MagnifyingGlassIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <>
        <circle cx="10.5" cy="10.5" r="6.5" />
        <path d="m15.1 15.1 4.9 4.9" />
      </>
    </Icon>
  )
}

export function XMarkIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M6 18 18 6M6 6l12 12" />
    </Icon>
  )
}

export function PlusIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M12 4.5v15m7.5-7.5h-15" />
    </Icon>
  )
}

export function CheckIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="m4.5 12.75 6 6 9-13.5" />
    </Icon>
  )
}

export function ChevronRightIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="m8.25 4.5 7.5 7.5-7.5 7.5" />
    </Icon>
  )
}

export function InformationCircleIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="m11.25 11.25.041-.02a.75.75 0 0 1 1.063.852l-.708 2.836a.75.75 0 0 0 1.063.853l.041-.021M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9-3.75h.008v.008H12V8.25Z" />
    </Icon>
  )
}

export function StarIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M11.48 3.499a.562.562 0 0 1 1.04 0l2.125 5.111a.563.563 0 0 0 .475.345l5.518.442c.499.04.701.663.321.988l-4.204 3.602a.563.563 0 0 0-.182.557l1.285 5.385a.562.562 0 0 1-.84.61l-4.725-2.885a.562.562 0 0 0-.586 0L6.982 20.54a.562.562 0 0 1-.84-.61l1.285-5.386a.562.562 0 0 0-.182-.557l-4.204-3.602a.562.562 0 0 1 .321-.988l5.518-.442a.563.563 0 0 0 .475-.345L11.48 3.5Z" />
    </Icon>
  )
}

export function BoltIcon(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="m13.5 2.25-9 12h6.75L10.5 21.75l9-12h-6.75l.75-7.5Z" />
    </Icon>
  )
}
