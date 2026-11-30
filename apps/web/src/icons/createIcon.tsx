import { createElement, type ReactNode, type SVGProps } from "react";

type IconNode = ReadonlyArray<readonly [string, Readonly<Record<string, string | number>>]>;

export interface IconProps extends SVGProps<SVGSVGElement> {
  readonly size?: number | string | undefined;
}

export type IconComponent = (props: IconProps) => ReactNode;

// Hoisted to the <svg> so stroke utilities and theme CSS reach every path.
const HOISTED_ATTRIBUTES = new Set(["key", "strokeWidth", "strokeLinecap", "strokeLinejoin"]);

function hasAccessibleName(props: IconProps): boolean {
  return Object.keys(props).some(
    (name) => name.startsWith("aria-") || name === "role" || name === "title",
  );
}

export function createIcon(node: IconNode): IconComponent {
  const paths = node.map(([tag, attributes], index) =>
    createElement(tag, {
      ...Object.fromEntries(
        Object.entries(attributes).filter(([name]) => !HOISTED_ATTRIBUTES.has(name)),
      ),
      key: index,
    }),
  );
  return function Icon({ size = 24, strokeWidth = 1.5, className, children, ...props }) {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden={hasAccessibleName(props) || children ? undefined : true}
        // Themes target `svg.lucide` (THEME_GUIDE in packages/shared/src/themeCss.ts).
        className={className ? `lucide ${className}` : "lucide"}
        {...props}
      >
        {paths}
        {children}
      </svg>
    );
  };
}
