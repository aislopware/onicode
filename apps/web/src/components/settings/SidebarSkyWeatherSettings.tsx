import {
  DEFAULT_UNIFIED_SETTINGS,
  type SidebarSkyWeatherLocation,
} from "@onicode/contracts/settings";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { CheckIcon, GlobeIcon, RefreshCwIcon, SearchIcon } from "~/icons";
import { cn } from "~/lib/utils";
import type { SkyWeatherCondition } from "../sidebarSky/skyWeatherModel";
import {
  searchSidebarSkyLocations,
  sidebarSkyWeatherController,
  useSidebarSkyWeather,
  type SidebarSkyLocationSearchResult,
} from "../sidebarSky/skyWeatherService";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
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
  onUpdate,
}: {
  readonly enabled: boolean;
  readonly location: SidebarSkyWeatherLocation | null;
  readonly onUpdate: (patch: {
    readonly sidebarSkyWeatherEnabled?: boolean;
    readonly sidebarSkyWeatherLocation?: SidebarSkyWeatherLocation | null;
  }) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const weather = useSidebarSkyWeather();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [results, setResults] = useState<readonly SidebarSkyLocationSearchResult[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const searchAbortRef = useRef<AbortController | null>(null);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- keeps weather controller in sync while Settings is open even if the sidebar is collapsed
  useEffect(() => {
    sidebarSkyWeatherController.configure({
      enabled,
      manualLocation: location,
    });
  }, [enabled, location]);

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
          setSearching(false);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setResults([]);
          setSearching(false);
          setSearchError(true);
        });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      searchAbortRef.current?.abort();
    };
  }, [popoverOpen, query]);

  const summary = weather.atmosphere?.summary;
  const conditionText = summary ? m(CONDITION_LABELS[summary.condition]) : null;
  const temperatureRounded = summary ? Math.round(summary.temperatureC) : null;
  const coldThresholdRounded = summary ? Math.round(summary.coldThresholdC) : null;
  const regionalMeanRounded = summary ? Math.round(summary.regionalAnnualMeanC) : null;

  const weatherDescription = (() => {
    if (!enabled) {
      return gt`Match the sidebar landscape to local clouds, rain, wind, and cold-weather snow.`;
    }
    if (
      summary &&
      conditionText !== null &&
      temperatureRounded !== null &&
      coldThresholdRounded !== null &&
      regionalMeanRounded !== null
    ) {
      return gt`${{ location: summary.locationLabel }} · ${{ temperature: temperatureRounded }}°C · ${{ condition: conditionText }} (cold snow below ${{ threshold: coldThresholdRounded }}°C, regional avg ${{ mean: regionalMeanRounded }}°C).`;
    }
    if (weather.status === "error") {
      return gt`Unable to reach the weather service right now. Falling back to the time-of-day sky.`;
    }
    return gt`Syncing local clouds, rain, wind, and regional cold-weather snow.`;
  })();

  const triggerLabel = location
    ? location.country
      ? `${location.name}, ${location.country}`
      : location.name
    : weather.location?.label
      ? gt`Automatic (${{ location: weather.location.label }})`
      : gt`Automatic`;

  const handleRefresh = () => {
    setRefreshing(true);
    void sidebarSkyWeatherController.refresh({ forceLocation: location === null }).finally(() => {
      setRefreshing(false);
    });
  };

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
                <RefreshCwIcon className={cn("size-3.5", refreshing && "animate-spin")} />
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
          description={gt`Detected automatically from your network, or pick a city if you use a VPN.`}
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
                setPopoverOpen(nextOpen);
                if (!nextOpen) {
                  setQuery("");
                  setResults([]);
                  setSearchError(false);
                }
              }}
            >
              <PopoverTrigger
                render={
                  <Button
                    aria-label={gt`Weather location`}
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
                      aria-label={gt`Search city`}
                      autoFocus
                      onChange={(event) => {
                        const next = event.currentTarget.value;
                        setQuery(next);
                        if (next.trim().length < 2) {
                          setResults([]);
                          setSearching(false);
                          setSearchError(false);
                        }
                      }}
                      placeholder={gt`Search city…`}
                      size="sm"
                      value={query}
                    />
                  </InputGroup>
                  <div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
                    <button
                      type="button"
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent",
                        location === null && "bg-accent/70",
                      )}
                      onClick={() => {
                        onUpdate({ sidebarSkyWeatherLocation: null });
                        setPopoverOpen(false);
                      }}
                    >
                      <span className="truncate text-foreground">{gt`Automatic`}</span>
                      {location === null ? (
                        <CheckIcon className="size-3.5 shrink-0 text-foreground" />
                      ) : null}
                    </button>
                    {searching ? (
                      <p className="px-2 py-2 text-xs text-muted-foreground">{gt`Searching…`}</p>
                    ) : searchError ? (
                      <p className="px-2 py-2 text-xs text-muted-foreground">
                        {gt`Could not search cities right now.`}
                      </p>
                    ) : query.trim().length >= 2 && results.length === 0 ? (
                      <p className="px-2 py-2 text-xs text-muted-foreground">
                        {gt`No matching cities.`}
                      </p>
                    ) : (
                      results.map((item) => {
                        const subtitle = formatLocationSubtitle(item);
                        const selected =
                          location !== null &&
                          Math.abs(location.latitude - item.latitude) < 0.01 &&
                          Math.abs(location.longitude - item.longitude) < 0.01;
                        return (
                          <button
                            key={`${item.name}-${item.latitude}-${item.longitude}`}
                            type="button"
                            className={cn(
                              "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent",
                              selected && "bg-accent/70",
                            )}
                            onClick={() => {
                              onUpdate({ sidebarSkyWeatherLocation: toSettingLocation(item) });
                              setPopoverOpen(false);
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
                      })
                    )}
                  </div>
                </div>
              </PopoverPopup>
            </Popover>
          }
        />
      ) : null}
    </>
  );
}
