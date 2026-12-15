import {
  DEFAULT_UNIFIED_SETTINGS,
  type SidebarSkyWeatherLocation,
} from "@onicode/contracts/settings";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { useEffect, useId, useRef, useState } from "react";

import { CheckIcon, GlobeIcon, SearchIcon } from "~/icons";
import { isImeKeyDown } from "~/lib/imeKeyDown";
import { cn } from "~/lib/utils";
import { formatSkyLocationLabel, type SkyWeatherCondition } from "../sidebarSky/skyWeatherModel";
import {
  searchSidebarSkyLocations,
  sidebarSkyWeatherController,
  useSidebarSkyWeather,
  type SidebarSkyLocationSearchResult,
} from "../sidebarSky/skyWeatherService";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const CONDITION_LABELS: Record<SkyWeatherCondition, string | Msg> = {
  clear: msg("Clear"),
  "partly-cloudy": msg("Partly cloudy"),
  overcast: msg("Overcast"),
  fog: msg("Fog"),
  drizzle: msg("Drizzle"),
  "rain-light": msg("Light rain"),
  "rain-moderate": msg("Moderate rain"),
  "rain-heavy": msg("Heavy rain"),
  thunderstorm: msg("Thunderstorm"),
  "snow-light": msg("Light snow"),
  "snow-moderate": msg("Moderate snow"),
  "snow-heavy": msg("Heavy snow"),
  sleet: msg("Wintry mix"),
};

function formatLocationSubtitle(item: SidebarSkyLocationSearchResult): string {
  const parts = [item.admin1, item.country].filter(
    (part): part is string => Boolean(part) && part!.toLowerCase() !== item.name.toLowerCase(),
  );
  return parts.join(", ");
}

function toSettingLocation(item: SidebarSkyLocationSearchResult): SidebarSkyWeatherLocation {
  return {
    name: item.name,
    ...(item.country ? { country: item.country } : {}),
    latitude: item.latitude,
    longitude: item.longitude,
    ...(item.timezone ? { timezone: item.timezone } : {}),
  };
}

export function SidebarSkyWeatherSettings({
  enabled,
  location,
  hydrated = true,
  onUpdate,
}: {
  readonly enabled: boolean;
  readonly location: SidebarSkyWeatherLocation | null;
  readonly hydrated?: boolean;
  readonly onUpdate: (patch: {
    readonly sidebarSkyWeatherEnabled?: boolean;
    readonly sidebarSkyWeatherLocation?: SidebarSkyWeatherLocation | null;
  }) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const listboxId = useId();
  const searchableSetting = useSearchableSetting();
  const weather = useSidebarSkyWeather();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [settledQuery, setSettledQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [results, setResults] = useState<readonly SidebarSkyLocationSearchResult[]>([]);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const searchAbortRef = useRef<AbortController | null>(null);

  const closePopover = () => {
    searchAbortRef.current?.abort();
    setPopoverOpen(false);
    setQuery("");
    setSettledQuery("");
    setResults([]);
    setSearching(false);
    setSearchError(false);
    setHighlightedIndex(0);
  };

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- keeps weather controller in sync while Settings is open even if the sidebar is collapsed
  useEffect(() => {
    if (!hydrated) return;
    sidebarSkyWeatherController.configure({
      enabled,
      manualLocation: location,
    });
  }, [enabled, hydrated, location]);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- debounced city geocoding search with abort cleanup
  useEffect(() => {
    const trimmed = query.trim();
    if (!popoverOpen || trimmed.length < 2) {
      searchAbortRef.current?.abort();
      return;
    }
    const timer = window.setTimeout(() => {
      searchAbortRef.current?.abort();
      const controller = new AbortController();
      searchAbortRef.current = controller;
      setSearching(true);
      setSearchError(false);
      void searchSidebarSkyLocations(trimmed, { signal: controller.signal })
        .then((nextResults) => {
          if (controller.signal.aborted) return;
          setResults(nextResults);
          setSettledQuery(trimmed);
          setSearching(false);
          setHighlightedIndex(nextResults.length > 0 ? 1 : 0);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setResults([]);
          setSettledQuery(trimmed);
          setSearching(false);
          setSearchError(true);
          setHighlightedIndex(0);
        });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      searchAbortRef.current?.abort();
    };
  }, [popoverOpen, query]);

  const summary = weather.atmosphere?.summary;
  const conditionText = summary ? m(CONDITION_LABELS[summary.observedCondition]) : null;
  const temperatureRounded = summary ? Math.round(summary.temperatureC) : null;
  const coldThresholdRounded = summary ? Math.round(summary.coldThresholdC) : null;
  const regionalMeanRounded = summary ? Math.round(summary.regionalAnnualMeanC) : null;

  const weatherDescription = (() => {
    if (!enabled) {
      return gt`Match the sidebar landscape to local clouds, rain, wind, and cold-weather snow via Open-Meteo.`;
    }
    if (
      summary &&
      conditionText !== null &&
      temperatureRounded !== null &&
      coldThresholdRounded !== null &&
      regionalMeanRounded !== null
    ) {
      if (summary.snowSource === "cold-climate" && summary.baselineMeasured) {
        return gt`${{ location: summary.locationLabel }} · ${{ temperature: temperatureRounded }}°C · ${{ condition: conditionText }} · cold snow active (below ${{ threshold: coldThresholdRounded }}°C, regional avg ${{ mean: regionalMeanRounded }}°C).`;
      }
      if (summary.baselineMeasured) {
        return gt`${{ location: summary.locationLabel }} · ${{ temperature: temperatureRounded }}°C · ${{ condition: conditionText }} (cold snow below ${{ threshold: coldThresholdRounded }}°C, regional avg ${{ mean: regionalMeanRounded }}°C).`;
      }
      return gt`${{ location: summary.locationLabel }} · ${{ temperature: temperatureRounded }}°C · ${{ condition: conditionText }}.`;
    }
    if (weather.status === "error") {
      return gt`Unable to reach the weather service right now. Falling back to the time-of-day sky.`;
    }
    return gt`Syncing local clouds, rain, wind, and regional cold-weather snow via Open-Meteo.`;
  })();

  const triggerLabel = location
    ? formatSkyLocationLabel(location.name, location.country)
    : weather.location?.label
      ? gt`Automatic (${{ location: weather.location.label }})`
      : gt`Automatic`;

  const handleRefresh = () => {
    setRefreshing(true);
    void sidebarSkyWeatherController.refresh({ forceLocation: location === null }).finally(() => {
      setRefreshing(false);
    });
  };

  const trimmedQuery = query.trim();
  const visibleResults =
    !searching && trimmedQuery.length >= 2 && settledQuery === trimmedQuery ? results : [];
  const optionCount = 1 + visibleResults.length;
  const clampedHighlight = Math.min(highlightedIndex, optionCount - 1);
  const activeOptionId = `${listboxId}-option-${clampedHighlight}`;
  const showEmpty =
    !searching &&
    !searchError &&
    trimmedQuery.length >= 2 &&
    settledQuery === trimmedQuery &&
    visibleResults.length === 0;

  return (
    <>
      <SettingsRow
        {...searchableSetting("sidebar-sky-weather")}
        description={weatherDescription}
        resetAction={
          enabled !== DEFAULT_UNIFIED_SETTINGS.sidebarSkyWeatherEnabled ? (
            <SettingResetButton
              ariaLabel={gt`Reset weather sync to default`}
              onClick={() =>
                onUpdate({
                  sidebarSkyWeatherEnabled: DEFAULT_UNIFIED_SETTINGS.sidebarSkyWeatherEnabled,
                })
              }
            />
          ) : null
        }
        control={
          <div className="flex items-center gap-2">
            {enabled ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    aria-label={gt`Refresh weather now`}
                    disabled={refreshing}
                    onClick={handleRefresh}
                    size="icon-sm"
                    variant="ghost-muted"
                  />
                }
                label={gt`Refresh weather`}
                side="bottom"
              >
                <RefreshIcon refreshing={refreshing} size="sm" />
              </SharedTooltipTrigger>
            ) : null}
            <Switch
              checked={enabled}
              onCheckedChange={(checked) =>
                onUpdate({ sidebarSkyWeatherEnabled: Boolean(checked) })
              }
              aria-label={gt`Sync scenery with weather`}
            />
          </div>
        }
      />
      {enabled ? (
        <SettingsRow
          {...searchableSetting("sidebar-sky-weather-location")}
          description={
            <T>
              Detected automatically from your IP (GeoJS / ipwho.is), or pick a city if you use a
              VPN. Weather data adapted and rounded from{" "}
              <a
                className="underline underline-offset-2 hover:text-foreground"
                href="https://open-meteo.com/"
                rel="noreferrer noopener"
                target="_blank"
              >
                Open-Meteo.com
              </a>
              .
            </T>
          }
          resetAction={
            location !== null ? (
              <SettingResetButton
                ariaLabel={gt`Reset weather location to automatic`}
                onClick={() => onUpdate({ sidebarSkyWeatherLocation: null })}
              />
            ) : null
          }
          control={
            <Popover
              open={popoverOpen}
              onOpenChange={(nextOpen) => {
                if (nextOpen) {
                  setPopoverOpen(true);
                  setHighlightedIndex(0);
                } else {
                  closePopover();
                }
              }}
            >
              <PopoverTrigger
                render={
                  <Button
                    aria-label={gt`Weather location: ${{ location: triggerLabel }}`}
                    className="w-full max-w-56 justify-start sm:w-auto"
                    size="sm"
                    variant="outline"
                  />
                }
              >
                <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{triggerLabel}</span>
              </PopoverTrigger>
              <PopoverPopup align="end" padding="compact" width="sm" resizes>
                <div className="flex flex-col gap-1.5">
                  <InputGroup>
                    <InputGroupAddon>
                      <SearchIcon className="size-3.5 text-muted-foreground" />
                    </InputGroupAddon>
                    <InputGroupInput
                      aria-activedescendant={activeOptionId}
                      aria-autocomplete="list"
                      aria-controls={listboxId}
                      aria-expanded={popoverOpen}
                      aria-label={gt`Search city`}
                      autoFocus
                      onChange={(event) => {
                        const next = event.currentTarget.value;
                        const nextTrimmed = next.trim();
                        searchAbortRef.current?.abort();
                        setQuery(next);
                        setHighlightedIndex(0);
                        setResults([]);
                        setSettledQuery("");
                        if (nextTrimmed.length < 2) {
                          setSearching(false);
                          setSearchError(false);
                        } else {
                          setSearching(true);
                          setSearchError(false);
                        }
                      }}
                      onKeyDown={(event) => {
                        if (isImeKeyDown(event.nativeEvent)) return;
                        if (event.key === "ArrowDown") {
                          event.preventDefault();
                          setHighlightedIndex((prev) => Math.min(optionCount - 1, prev + 1));
                        } else if (event.key === "ArrowUp") {
                          event.preventDefault();
                          setHighlightedIndex((prev) => Math.max(0, prev - 1));
                        } else if (event.key === "Enter") {
                          event.preventDefault();
                          if (
                            searching ||
                            (trimmedQuery.length >= 2 && settledQuery !== trimmedQuery)
                          ) {
                            return;
                          }
                          if (clampedHighlight === 0) {
                            onUpdate({ sidebarSkyWeatherLocation: null });
                            closePopover();
                          } else {
                            const selectedItem = visibleResults[clampedHighlight - 1];
                            if (selectedItem) {
                              onUpdate({
                                sidebarSkyWeatherLocation: toSettingLocation(selectedItem),
                              });
                              closePopover();
                            }
                          }
                        }
                      }}
                      placeholder={gt`Search city…`}
                      role="combobox"
                      size="sm"
                      value={query}
                    />
                  </InputGroup>
                  <div
                    aria-label={gt`Weather locations`}
                    className="flex max-h-56 flex-col gap-0.5 overflow-y-auto"
                    id={listboxId}
                    role="listbox"
                  >
                    <button
                      aria-selected={location === null}
                      id={`${listboxId}-option-0`}
                      role="option"
                      type="button"
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none",
                        (location === null || clampedHighlight === 0) && "bg-accent/70",
                      )}
                      onMouseEnter={() => setHighlightedIndex(0)}
                      onClick={() => {
                        onUpdate({ sidebarSkyWeatherLocation: null });
                        closePopover();
                      }}
                    >
                      <span className="truncate text-foreground">{gt`Automatic`}</span>
                      {location === null ? (
                        <CheckIcon className="size-3.5 shrink-0 text-foreground" />
                      ) : null}
                    </button>
                    {visibleResults.map((item, index) => {
                      const optionIndex = index + 1;
                      const subtitle = formatLocationSubtitle(item);
                      const selected =
                        location !== null &&
                        Math.abs(location.latitude - item.latitude) < 0.01 &&
                        Math.abs(location.longitude - item.longitude) < 0.01;
                      return (
                        <button
                          aria-selected={selected}
                          id={`${listboxId}-option-${optionIndex}`}
                          key={`${item.name}-${item.latitude}-${item.longitude}`}
                          role="option"
                          type="button"
                          className={cn(
                            "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none",
                            (selected || clampedHighlight === optionIndex) && "bg-accent/70",
                          )}
                          onMouseEnter={() => setHighlightedIndex(optionIndex)}
                          onClick={() => {
                            onUpdate({ sidebarSkyWeatherLocation: toSettingLocation(item) });
                            closePopover();
                          }}
                        >
                          <span className="min-w-0 flex-1 truncate">
                            <span className="text-foreground">{item.name}</span>
                            {subtitle ? (
                              <span className="ml-1.5 text-muted-foreground">{subtitle}</span>
                            ) : null}
                          </span>
                          {selected ? (
                            <CheckIcon className="size-3.5 shrink-0 text-foreground" />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                  {searching ? (
                    <p
                      aria-live="polite"
                      className="px-2 py-1.5 text-xs text-muted-foreground"
                      role="status"
                    >
                      {gt`Searching…`}
                    </p>
                  ) : searchError ? (
                    <p
                      aria-live="polite"
                      className="px-2 py-1.5 text-xs text-muted-foreground"
                      role="status"
                    >
                      {gt`Could not search cities right now.`}
                    </p>
                  ) : showEmpty ? (
                    <p
                      aria-live="polite"
                      className="px-2 py-1.5 text-xs text-muted-foreground"
                      role="status"
                    >
                      {gt`No matching cities.`}
                    </p>
                  ) : null}
                </div>
              </PopoverPopup>
            </Popover>
          }
        />
      ) : null}
    </>
  );
}
