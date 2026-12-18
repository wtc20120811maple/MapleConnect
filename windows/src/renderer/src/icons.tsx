import React from 'react'

type P = { size?: number }

function Svg({ size = 20, children }: P & { children: React.ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  )
}

export const PhoneIcon = ({ size = 20 }: P) => (
  <Svg size={size}>
    <rect x="7" y="2.5" width="10" height="19" rx="2.6" />
    <path d="M10.5 5.2h3" />
    <circle cx="12" cy="18.2" r="0.4" fill="currentColor" />
  </Svg>
)

export const PcIcon = ({ size = 20 }: P) => (
  <Svg size={size}>
    <rect x="2.5" y="4" width="19" height="12.5" rx="2" />
    <path d="M8 20.5h8M12 16.5v4" />
  </Svg>
)

export const RefreshIcon = ({ size = 18 }: P) => (
  <Svg size={size}>
    <path d="M20.5 12a8.5 8.5 0 1 1-2.4-5.9" />
    <path d="M20.7 4.2v4.4h-4.4" />
  </Svg>
)

export const SettingsIcon = ({ size = 20 }: P) => (
  <Svg size={size}>
    <circle cx="12" cy="12" r="3.1" />
    <path d="M19.4 12c0 .5-.1 1-.2 1.5l2 1.5-2 3.4-2.4-.9c-.8.7-1.7 1.2-2.7 1.5l-.4 2.5h-4l-.4-2.5c-1-.3-1.9-.8-2.7-1.5l-2.4.9-2-3.4 2-1.5a7 7 0 0 1 0-3l-2-1.5 2-3.4 2.4.9c.8-.7 1.7-1.2 2.7-1.5l.4-2.5h4l.4 2.5c1 .3 1.9.8 2.7 1.5l2.4-.9 2 3.4-2 1.5c.1.5.2 1 .2 1.5Z" />
  </Svg>
)

export const SendIcon = ({ size = 18 }: P) => (
  <Svg size={size}>
    <path d="M21 3 10.5 13.5" />
    <path d="M21 3 14 21l-3.5-7.5L3 10Z" />
  </Svg>
)

export const SlidersIcon = ({ size = 18 }: P) => (
  <Svg size={size}>
    <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
    <circle cx="15" cy="7" r="2.2" />
    <circle cx="9" cy="17" r="2.2" />
  </Svg>
)

export const StopIcon = ({ size = 16 }: P) => (
  <Svg size={size}>
    <rect x="6" y="6" width="12" height="12" rx="2.4" fill="currentColor" stroke="none" />
  </Svg>
)

export const CastIcon = ({ size = 20 }: P) => (
  <Svg size={size}>
    <path d="M2.5 16.5v3.9M2.5 12.2a8.2 8.2 0 0 1 8.2 8.2M2.5 7.4A13 13 0 0 1 15.4 20v.1" />
    <rect x="8.5" y="4.5" width="12.5" height="12" rx="1.8" />
    <path d="M8.5 11.5H7" />
  </Svg>
)

export const FolderIcon = ({ size = 18 }: P) => (
  <Svg size={size}>
    <path d="M3 7.5a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
  </Svg>
)

export const FileIcon = ({ size = 18 }: P) => (
  <Svg size={size}>
    <path d="M6 2.8h7.5L19 8.3v12.9H6Z" />
    <path d="M13.5 2.8v5.5H19" />
  </Svg>
)

export const CloseIcon = ({ size = 16 }: P) => (
  <Svg size={size}>
    <path d="M5.5 5.5l13 13M18.5 5.5l-13 13" />
  </Svg>
)

export const CheckIcon = ({ size = 16 }: P) => (
  <Svg size={size}>
    <path d="M4 12.5l5 5L20 6.5" />
  </Svg>
)

export const ArrowDownIcon = ({ size = 14 }: P) => (
  <Svg size={size}>
    <path d="M12 3.5v17M5.5 14l6.5 6.5L18.5 14" />
  </Svg>
)

export const ArrowUpIcon = ({ size = 14 }: P) => (
  <Svg size={size}>
    <path d="M12 20.5v-17M5.5 10 12 3.5 18.5 10" />
  </Svg>
)

export const WifiIcon = ({ size = 16 }: P) => (
  <Svg size={size}>
    <path d="M2.5 8.8a14.5 14.5 0 0 1 19 0M6 12.5a9.6 9.6 0 0 1 12 0M9.4 16.2a4.6 4.6 0 0 1 5.2 0" />
    <circle cx="12" cy="19.4" r="0.8" fill="currentColor" stroke="none" />
  </Svg>
)

export const LinkIcon = ({ size = 18 }: P) => (
  <Svg size={size}>
    <path d="M10 14a4.6 4.6 0 0 0 6.5 0l3-3a4.6 4.6 0 0 0-6.5-6.5l-1.2 1.2" />
    <path d="M14 10a4.6 4.6 0 0 0-6.5 0l-3 3a4.6 4.6 0 0 0 6.5 6.5l1.2-1.2" />
  </Svg>
)

export const ExpandIcon = ({ size = 16 }: P) => (
  <Svg size={size}>
    <path d="M4 9V4h5M20 15v5h-5M4 15v5h5M20 9V4h-5" />
  </Svg>
)

export const ErrorIcon = ({ size = 22 }: P) => (
  <Svg size={size}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7.5v5.5M12 16.4v.2" />
  </Svg>
)

export const LockIcon = ({ size = 16 }: P) => (
  <Svg size={size}>
    <rect x="5" y="10.5" width="14" height="9.5" rx="2" />
    <path d="M8 10.5V7.6a4 4 0 0 1 8 0v2.9" />
  </Svg>
)

export const TrashIcon = ({ size = 16 }: P) => (
  <Svg size={size}>
    <path d="M4 6.5h16M9.5 6V4.4a1.4 1.4 0 0 1 1.4-1.4h2.2a1.4 1.4 0 0 1 1.4 1.4V6M6.5 6.5l.9 12.6a1.8 1.8 0 0 0 1.8 1.7h5.6a1.8 1.8 0 0 0 1.8-1.7l.9-12.6" />
  </Svg>
)

export const EditIcon = ({ size = 15 }: P) => (
  <Svg size={size}>
    <path d="M4 20h4L20.5 7.5a2.1 2.1 0 0 0-3-3L5 17l-1 4Z" />
  </Svg>
)

export const PowerIcon = ({ size = 16 }: P) => (
  <Svg size={size}>
    <path d="M12 3v8" />
    <path d="M6.3 6.3a8 8 0 1 0 11.4 0" />
  </Svg>
)
