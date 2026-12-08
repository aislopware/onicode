import { expect, it } from "vite-plus/test";

import { parseXml } from "./documentPreviewXml";
import { mediaFragment, ttmlCaptions } from "./epubMedia";

const ttml = "http://www.w3.org/ns/ttml";
const dfxp = "http://www.w3.org/2006/04/ttaf1";
const smpte = 'p:timeBase="smpte" p:markerMode="continuous"';
const ntscRate = 'p:frameRate="30" p:frameRateMultiplier="1000 1001"';

it.each([
  [
    "a begin at a dropped NTSC frame label",
    `${smpte} ${ntscRate} p:dropMode="dropNTSC"`,
    'begin="00:01:00:00"',
  ],
  [
    "a begin whose drop minute has no frame left",
    `${smpte} p:frameRate="2" p:dropMode="dropNTSC"`,
    'begin="00:01:00"',
  ],
  ["a begin past the frame rate", 'p:frameRate="25"', 'begin="00:00:01:25"'],
  ["a fractional clock in SMPTE time", `${smpte} p:frameRate="25"`, 'begin="00:01:00.5"'],
  ["a seconds offset in SMPTE time", `${smpte} p:frameRate="25"`, 'begin="10s"'],
  ["a tick offset in SMPTE time", `${smpte} p:frameRate="25"`, 'begin="10t"'],
  ["an unknown begin", "", 'begin="soon"'],
  ["an unknown end", "", 'end="soon"'],
  ["an unknown dur", "", 'dur="soon"'],
])("leaves out a caption with %s", (_label, parameters, timing) => {
  const captions = parseXml(`
    <tt xmlns="${ttml}" xmlns:p="${ttml}#parameter" ${parameters}>
      <body><div end="00:01:30:00"><p ${timing}>Door closes</p></div></body>
    </tt>
  `);
  expect(ttmlCaptions(captions)).toBe("");
});

it.each([
  ["a later valid time", "clip.wav#t=1&t=2", "#t=2"],
  ["a valid time before an invalid one", "clip.wav#t=2&t=bad", "#t=2"],
])("media fragments use the last valid temporal value: %s", (_, href, fragment) => {
  expect(mediaFragment(href)).toBe(fragment);
});
