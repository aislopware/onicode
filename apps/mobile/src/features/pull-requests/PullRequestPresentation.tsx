import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import type { ChangeRequestTerminology } from "@onicode/client-runtime/source-control-clients";
import type { PullRequestActor } from "@onicode/contracts";
import hugeiconsAlert02 from "@hugeicons/core-free-icons/Alert02Icon";
import { Image } from "expo-image";
import { useGT, select } from "gt-react-native";
import { View } from "react-native";
import { useResolveClassNames } from "uniwind";

import { AppText as Text } from "../../components/ui/AppText";
import { createIcon } from "../../components/ui/createIcon";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import { EmptyState } from "../../components/ui/EmptyState";

const IconAlertTriangle = createIcon(hugeiconsAlert02);

export function PullRequestReadStatus(props: {
  readonly pending: boolean;
  readonly error: string | null;
  readonly terminology: ChangeRequestTerminology;
  readonly onOpenSettings?: () => void;
}) {
  const gt = useGT();
  return props.pending ? (
    <AppActivityIndicator className="my-12" colorClassName="accent-icon" />
  ) : props.error ? (
    <EmptyState
      title={gt`Couldn't load this ${select(
        { term: changeRequestTermKind(props.terminology) },
        {
          mr: "merge request",
          cr: "change request",
          other: "pull request",
        },
      )}`}
      detail={props.error}
      {...(props.onOpenSettings === undefined
        ? {}
        : { actionLabel: gt`Open settings`, onAction: props.onOpenSettings })}
      variant="plain"
    />
  ) : null;
}

export function PullRequestConflictBadge(props: { readonly surfaceClassName: string }) {
  const { color } = useResolveClassNames("text-danger-foreground");
  const { color: surface } = useResolveClassNames(props.surfaceClassName);
  return (
    <View pointerEvents="none" className="absolute -right-1 -bottom-1">
      <IconAlertTriangle size={15} strokeWidth={2.5} color={surface} fill={surface} />
      <View className="absolute inset-0">
        <IconAlertTriangle size={15} strokeWidth={2.5} color={color} />
      </View>
    </View>
  );
}

export function PullRequestAvatar(props: {
  readonly actor: PullRequestActor | null;
  readonly size?: number;
  /** Beside the login in an accessible header, where reading it would repeat the name. */
  readonly decorative?: boolean;
}) {
  const size = props.size ?? 24;
  return props.actor?.avatarUrl ? (
    <Image
      source={{ uri: props.actor.avatarUrl }}
      recyclingKey={props.actor.avatarUrl}
      accessibilityLabel={props.decorative ? undefined : props.actor.login}
      style={{ width: size, height: size, borderRadius: size / 2 }}
      cachePolicy="memory-disk"
    />
  ) : (
    <View
      accessibilityElementsHidden={props.decorative}
      importantForAccessibility={props.decorative ? "no-hide-descendants" : "auto"}
      className="items-center justify-center rounded-full bg-grouped-card"
      style={{ width: size, height: size }}
    >
      <Text className="font-oni-medium text-foreground-muted" style={{ fontSize: size * 0.45 }}>
        {props.actor ? [...props.actor.login][0]?.toUpperCase() : "?"}
      </Text>
    </View>
  );
}

export function PullRequestDiffStats(props: {
  readonly additions: number;
  readonly deletions: number;
  readonly compact?: boolean;
}) {
  const textSize = props.compact ? "text-2xs" : "text-xs";
  const locale = useFormattingLocale();
  return (
    <View className="shrink-0 flex-row items-center gap-2">
      {!props.compact || props.additions > 0 ? (
        <Text
          className={cn(textSize, "font-oni-medium tabular-nums text-adaptive-emerald-600-400")}
        >
          +{props.additions.toLocaleString(locale)}
        </Text>
      ) : null}
      {!props.compact || props.deletions > 0 ? (
        <Text className={cn(textSize, "font-oni-medium tabular-nums text-danger-foreground")}>
          −{props.deletions.toLocaleString(locale)}
        </Text>
      ) : null}
    </View>
  );
}
