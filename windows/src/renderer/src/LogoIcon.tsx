import logoUrl from '../../../resources/icon.png'

type Props = {
  size?: number
  className?: string
  alt?: string
}

/**
 * 应用内品牌 Logo：直接使用由 scripts/gen-icons.mjs 生成的 512px 应用图标
 * （白底圆角方形 + 完整插画）。顶栏 36px、更新日志 48px。
 */
export function LogoIcon({ size = 36, className, alt = '' }: Props) {
  return (
    <img
      className={className ? `logo-icon ${className}` : 'logo-icon'}
      src={logoUrl}
      width={size}
      height={size}
      alt={alt}
      aria-hidden={alt ? undefined : true}
      draggable={false}
      style={{ width: size, height: size }}
    />
  )
}
