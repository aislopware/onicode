import { describe, expect, it } from "vite-plus/test";

import { embeddedScripts, withEmbeddedScripts } from "./embeddedScripts.ts";

function scriptsOf(command: string) {
  return embeddedScripts(command).map((script) => {
    script.starts.forEach((start, index) => {
      expect(start).toBeLessThan(script.ends[index]!);
      if (index > 0) expect(start).toBeGreaterThanOrEqual(script.ends[index - 1]!);
    });
    return [
      script.language,
      script.text,
      command.slice(script.starts[0], script.ends.at(-1)),
    ] as const;
  });
}

const pythonScript = `from pathlib import Path
import json

# print every package.json name and version
for p in sorted(Path('.').glob('**/package.json')):
    data = json.loads(p.read_text())
    print(f"{data['name']:16} {data.get('version', '?')}")
`;

describe("embeddedScripts", () => {
  it("finds the script inside a Codex login-shell wrapper and the script inside that", () => {
    const inner = `console.log('interrupt fixture tool started'); setTimeout(() => {}, 30000)`;
    const command = `/bin/bash -lc "node -e \\"${inner}\\""`;
    expect(scriptsOf(command)).toEqual([
      ["shellscript", `node -e "${inner}"`, `node -e \\"${inner}\\"`],
      ["javascript", inner, inner],
    ]);
  });

  it("highlights a heredoc fed to an interpreter in that interpreter's language", () => {
    const command = `python3 - <<'PY'\n${pythonScript}PY`;
    expect(scriptsOf(command)).toEqual([["python", pythonScript, pythonScript]]);
  });

  it.each([
    [`bash -Ec 'echo hi'`, "shellscript", "echo hi"],
    [`bash -euo pipefail -c 'echo hi'`, "shellscript", "echo hi"],
    [`bash +x -c 'echo hi'`, "shellscript", "echo hi"],
    [`bash -c -- -e`, "shellscript", "-e"],
    [`bash -s -c 'echo 1' <<'EOF'\necho 2\nEOF`, "shellscript", "echo 1"],
    [`sh --rcfile /dev/null -c 'echo SCRIPT'`, "shellscript", "echo SCRIPT"],
    [`zsh -conoclobber 'echo hi'`, "shellscript", "echo hi"],
    [`zsh -Oc 'echo hi'`, "shellscript", "echo hi"],
    [`zsh -ofunctionargzero -c 'echo hi'`, "shellscript", "echo hi"],
    [`zsh --emulate sh -c 'echo hi'`, "shellscript", "echo hi"],
    [`fish -c -e "python3 -c 'print(1)'"`, "fish", "-e"],
    [`fish -lc 'echo hi'`, "fish", "echo hi"],
    [`fish -iNc'echo hi'`, "fish", "echo hi"],
    [`python3 -c 'print(1)'`, "python", "print(1)"],
    [`py -3 -c 'print(1)'`, "python", "print(1)"],
    [`"C:\\Program Files\\Python312\\python.exe" -c 'print(1)'`, "python", "print(1)"],
    [`node --eval "process.exit(0)"`, "javascript", "process.exit(0)"],
    [`node -p "1 + 2"`, "javascript", "1 + 2"],
    [`node -p -e "1 + 2"`, "javascript", "1 + 2"],
    [`node --print --eval "1 + 2"`, "javascript", "1 + 2"],
    [`bun -e 'console.log(Bun.version)'`, "typescript", "console.log(Bun.version)"],
    [`deno eval 'console.log(1)'`, "typescript", "console.log(1)"],
    [`deno eval --config deno.json 'console.log(1)'`, "typescript", "console.log(1)"],
    [`psql -f schema.sql -c 'select 1'`, "sql", "select 1"],
    [`node -C development -e 'console.log(1)'`, "javascript", "console.log(1)"],
    [
      `node --input-type module -e "import fs from 'node:fs'"`,
      "javascript",
      "import fs from 'node:fs'",
    ],
    [
      `node --env-file .env -e 'console.log(process.env.FOO)'`,
      "javascript",
      "console.log(process.env.FOO)",
    ],
    [`node --env-file-if-exists .env.local -e 'console.log(1)'`, "javascript", "console.log(1)"],
    [`node --experimental-loader ./loader.mjs -e 'console.log(1)'`, "javascript", "console.log(1)"],
    [`node --title 'build job' -e 'console.log(42)'`, "javascript", "console.log(42)"],
    [`node --inspect-port 9234 -e 'console.log(42)'`, "javascript", "console.log(42)"],
    [
      `node --dns-result-order ipv4first --icu-data-dir /tmp --v8-pool-size 2 --trace-event-file-pattern /dev/null --test-name-pattern foo --test-reporter spec --heapsnapshot-signal SIGUSR2 -e 'console.log(42)'`,
      "javascript",
      "console.log(42)",
    ],
    [
      `node --disable-warning ExperimentalWarning -e 'console.log(42)'`,
      "javascript",
      "console.log(42)",
    ],
    [`node --unhandled-rejections strict -e 'console.log(42)'`, "javascript", "console.log(42)"],
    [`node --redirect-warnings /dev/null -e 'console.log(42)'`, "javascript", "console.log(42)"],
    [`ruby -e 'puts 1'`, "ruby", "puts 1"],
    [`ruby -I lib -e 'puts 1'`, "ruby", "puts 1"],
    [`ruby -E UTF-8 -e 'puts 1'`, "ruby", "puts 1"],
    [`ruby --encoding UTF-8 -e 'puts 1'`, "ruby", "puts 1"],
    [`ruby --external-encoding UTF-8 -e 'puts 1'`, "ruby", "puts 1"],
    [`ruby --internal-encoding UTF-8 -e 'puts 1'`, "ruby", "puts 1"],
    [`ruby --enable frozen-string-literal -e 'puts 1'`, "ruby", "puts 1"],
    [`ruby --disable gems -e 'puts 1'`, "ruby", "puts 1"],
    [`ruby -wE UTF-8 -e 'puts 1'`, "ruby", "puts 1"],
    [`ruby -ne 'print if /foo/' input.txt`, "ruby", "print if /foo/"],
    [`python3 -uc 'print(1)'`, "python", "print(1)"],
    [`python3 -c'print(1)'`, "python", "print(1)"],
    [`python3 -uc'print(1)'`, "python", "print(1)"],
    [`python3 -uXdev -c'print(42)'`, "python", "print(42)"],
    [`python3 --check-hash-based-pycs always -c 'print(42)'`, "python", "print(42)"],
    [`node -pe 'process.version'`, "javascript", "process.version"],
    [`perl -E 'say 1'`, "perl", "say 1"],
    [`perl -e'print 1'`, "perl", "print 1"],
    [`perl -pe 's/foo/bar/' input.txt`, "perl", "s/foo/bar/"],
    [`perl -0777e'print 1'`, "perl", "print 1"],
    [`perl -l0123e 'print 42'`, "perl", "print 42"],
    [`perl -0777ne 'print length' input.txt`, "perl", "print length"],
    [`perl -I lib -Mstrict -pe 's/foo/bar/' input.txt`, "perl", "s/foo/bar/"],
    [`perl -nwIlib -e'print 1'`, "perl", "print 1"],
    [`perl -e'print 1;' file.txt -e 'print 2'`, "perl", "print 1;"],
    [`ruby -ne'puts $_' input.txt`, "ruby", "puts $_"],
    [`ruby -0777e'puts 42'`, "ruby", "puts 42"],
    [`ruby -W0e'puts 42'`, "ruby", "puts 42"],
    [`ruby -Kue'puts 42'`, "ruby", "puts 42"],
    [`ruby -e'puts 1' -- -e'puts 2'`, "ruby", "puts 1"],
    [`sqlite3 app.db "select * from users"`, "sql", "select * from users"],
    [`duckdb -s 'SELECT 42'`, "sql", "SELECT 42"],
    [`duckdb -newline -s app.db 'SELECT 42'`, "sql", "SELECT 42"],
    [`pwsh -NoProfile -Command "Get-ChildItem"`, "powershell", "Get-ChildItem"],
    [`powershell -NoP -Comm "Get-ChildItem"`, "powershell", "Get-ChildItem"],
    [`pwsh -cwa 'Get-ChildItem $args' -Recurse`, "powershell", "Get-ChildItem $args"],
    [
      `osascript -e 'tell application "Finder" to activate'`,
      "applescript",
      'tell application "Finder" to activate',
    ],
    [
      `osascript -l JavaScript -e 'Application("Finder").activate()'`,
      "javascript",
      'Application("Finder").activate()',
    ],
    [
      `osascript -lJavaScript <<'EOF'\nApplication("Finder").activate()\nEOF`,
      "javascript",
      'Application("Finder").activate()\n',
    ],
    [`osascript -l JavaScript -l AppleScript -e 'beep'`, "applescript", "beep"],
    [`env FOO=1 sudo -u bob python3 -c 'print(1)'`, "python", "print(1)"],
    [`env -- FOO=1 python3 -c 'print(1)'`, "python", "print(1)"],
    [`env -iu UNUSED python3 -c 'print(42)'`, "python", "print(42)"],
    [`env -iuUNUSED python3 -c 'print(42)'`, "python", "print(42)"],
    [`env -a custom python3 -c 'print(42)'`, "python", "print(42)"],
    [`env --argv0 custom node -e 'console.log(42)'`, "javascript", "console.log(42)"],
    [`env -ia custom python3 -c 'print(42)'`, "python", "print(42)"],
    [`sudo -Eu bob python3 -c 'print(1)'`, "python", "print(1)"],
    [`sudo -nHu postgres psql -c 'select 1'`, "sql", "select 1"],
    [`sudo -S -p '' python3 -c 'print(1)'`, "python", "print(1)"],
    [`sudo -Sp '' python3 -c 'print(1)'`, "python", "print(1)"],
    [`sudo -h localhost python3 -c 'print(1)'`, "python", "print(1)"],
    [`timeout 30 python3 -c 'print(1)'`, "python", "print(1)"],
    [`gtimeout 30 python3 -c 'print(1)'`, "python", "print(1)"],
    [`timeout -k 5 30s node -e 'console.log(1)'`, "javascript", "console.log(1)"],
    [`timeout -k5s -v -sKILL 10 bash -c 'echo hi'`, "shellscript", "echo hi"],
    [`timeout --kill-after 5 --signal KILL 30 bash -c 'echo hi'`, "shellscript", "echo hi"],
    [`timeout -fk 5 1.5m bash -c 'echo hi'`, "shellscript", "echo hi"],
    [`timeout -s KILL -v -- 0 bash -c 'echo hi'`, "shellscript", "echo hi"],
    [`timeout 30 env FOO=1 python3 -c 'print(1)'`, "python", "print(1)"],
    [`node --eval="process.exit(0)"`, "javascript", "process.exit(0)"],
    [`psql --command='select 1'`, "sql", "select 1"],
    [`psql -c 'select 1' <<'EOF'\nselect 2;\nEOF`, "sql", "select 1"],
    [`mysql -c -e 'select 1'`, "sql", "select 1"],
    [`psql -Atc 'select 1'`, "sql", "select 1"],
    [`mysql -Ne 'select 1'`, "sql", "select 1"],
    [`psql app <<'EOF'\nselect 1;\nEOF`, "sql", "select 1;\n"],
    [`echo "$(node -e 'console.log(1)')"`, "javascript", "console.log(1)"],
    [`python3 <<< 'print(1)'`, "python", "print(1)"],
    [
      `if false; then :; elif true; then node -e 'console.log(1)'; fi`,
      "javascript",
      "console.log(1)",
    ],
    [`ls [$(node -e 'console.log(1)')]`, "javascript", "console.log(1)"],
    [`arch -arch x86_64 node -e 'console.log(1)'`, "javascript", "console.log(1)"],
    [`arch -d DEBUG -e FOO=1 -arm64 ruby -e 'puts 1'`, "ruby", "puts 1"],
    [`pwsh -NoP -exec bypass -c "Get-Date"`, "powershell", "Get-Date"],
    [`pwsh -SettingsFile s.json -c "Get-Date"`, "powershell", "Get-Date"],
    [`powershell.exe -NoProfile -Comm "Get-Date"`, "powershell", "Get-Date"],
    [`bun --cwd dir -e 'console.log(1)'`, "typescript", "console.log(1)"],
    [`bun -d FOO:3 -l .js:jsx -e 'console.log(FOO)'`, "typescript", "console.log(FOO)"],
    [`zsh +bc 'echo hi'`, "shellscript", "echo hi"],
    [`FOO=$(python3 -c 'print(1)')`, "python", "print(1)"],
    [`export FOO=$(node -e 'console.log(1)')`, "javascript", "console.log(1)"],
    [`ARR=($(python3 -c 'print(1)'))`, "python", "print(1)"],
    [`a[$(python3 -c 'print(1)')]=2`, "python", "print(1)"],
    [`(( x = $(python3 -c 'print(1)') ))`, "python", "print(1)"],
    [`for (( i = $(python3 -c 'print(0)'); i < 1; i++ )); do :; done`, "python", "print(0)"],
  ])("finds the inline script in %s", (command, language, script) => {
    expect(scriptsOf(command)).toEqual([[language, script, script]]);
  });

  it.each([
    ["the file `cat` writes", `cat > src/app.ts <<'EOF'\nconst a = 1;\nEOF`, "typescript"],
    ["the file `tee` writes", `tee -a config.json <<EOF\n{}\nEOF`, "json"],
    ["its delimiter", `kubectl apply -f - <<'YAML'\nkind: Pod\nYAML`, "yaml"],
    ["the shell reading it", `bash <<'EOF'\necho hi\nEOF`, "shellscript"],
    ["Node.js with -p", `node -p <<'EOF'\n1 + 2\nEOF`, "javascript"],
    [
      "a shell reading stdin with -s and operands",
      `bash -euxs -- prod <<'EOF'\necho "$1"\nEOF`,
      "shellscript",
    ],
    ["a shell given a -o name with a c", `ksh -ocorrect <<'EOF'\necho hi\nEOF`, "shellscript"],
    ["zsh with -onoclobber", `zsh -onoclobber <<'EOF'\necho hi\nEOF`, "shellscript"],
    ["zsh with --emulate", `zsh --emulate sh <<'EOF'\necho hi\nEOF`, "shellscript"],
    ["psql reading stdin with -f -", `psql -f - <<'EOF'\nselect 1;\nEOF`, "sql"],
    ["psql reading stdin with --file=-", `psql --file=- <<'EOF'\nselect 1;\nEOF`, "sql"],
    ["psql reading stdin with attached -f-", `psql -Atf- <<'EOF'\nselect 1;\nEOF`, "sql"],
    ["psql mixing a file and -f -", `psql -f schema.sql -f - <<'EOF'\nselect 1;\nEOF`, "sql"],
  ])("takes a heredoc's language from %s", (_source, command, language) => {
    expect(scriptsOf(command).map(([lang]) => lang)).toEqual([language]);
  });

  it("reads CRLF line endings as line breaks while preserving source spans", () => {
    const command =
      "cat <<'EOF' > x.ts\r\nconst a = 1;\r\nEOF\r\npython3 -c 'print(1)'\r\necho done";
    expect(scriptsOf(command)).toEqual([
      ["typescript", "const a = 1;\n", "const a = 1;\r\n"],
      ["python", "print(1)", "print(1)"],
    ]);
  });

  it.each([
    ["a script file", `python3 build.py <<EOF\ndata\nEOF`],
    ["a module", `python3 -m json.tool <<EOF\n{}\nEOF`],
    ["a SQL file", `psql -f migrate.sql <<EOF\ny\nEOF`],
    ["a SQL file given with =", `psql --file=migrate.sql <<EOF\ny\nEOF`],
    ["plain commands", `rg -n "foo" src && git status`],
    ["an unnamed heredoc into a plain command", `git commit -F - <<'EOF'\nfix: x\nEOF`],
    ["an empty script", `bash -lc '   '`],
    ["a perl -i backup suffix of e", `perl -pie 's/foo/bar/' input.txt`],
    ["a ruby -i backup suffix of e", `ruby -ie 'puts 1' input.txt`],
    ["a python -W value of c", `python3 -Wc 'print(1)'`],
    ["pwsh printing its version", `pwsh -v -c 'Get-ChildItem'`],
    ["an attached python -W value starting with c", `python3 -Wc'print(1)'`],
    ["a bundled python -X consuming the next arg", `python3 -uX -c'print(42)'`],
    ["a bundled python -W consuming the next arg", `python3 -uW -c'print(42)'`],
    ["an attached python -m module before -c", `python3 -mthis -c'print(42)'`],
    ["a bundled python -m module before -c", `python3 -um this -c'print(42)'`],
    ["an attached perl -M module starting with e", `perl -Me'print 1'`],
    ["a bundled perl -I consuming the next arg", `perl -nwI -e'print 1'`],
    ["an invalid perl octal switch without leading 0", `perl -7e'print 1'`],
    ["an attached ruby -r require starting with e", `ruby -re'puts 1'`],
    ["a ruby -K option consuming e as its encoding", `ruby -Ke 'puts 42'`],
    ["a bundled ruby -I consuming the next arg", `ruby -wI -e'puts 42'`],
    ["a ruby -W category before e", `ruby -W:deprecatede'puts 42'`],
    ["a node -e flag with an attached value", `node -e'console.log(1)'`],
    ["an attached inline flag after --", `python3 -- -c'print(1)'`],
    [
      "a whitespace-only attached inline script before a heredoc",
      `python3 -c'   ' <<'EOF'\nprint(2)\nEOF`,
    ],
    ["an empty attached python -c before a heredoc", `python3 -c'' <<'EOF'\nprint(2)\nEOF`],
    ["an empty separate python -c before a heredoc", `python3 -c '' <<'EOF'\nprint(2)\nEOF`],
    ["a bare python -c before a heredoc", `python3 -c <<'EOF'\nprint(2)\nEOF`],
    ["a bare psql -c before a heredoc", `psql -c <<'EOF'\nselect 1;\nEOF`],
    ["a psql -d database named c", `psql -dc 'select 1'`],
    ["a bundled psql -f script file", `psql -Atf query.sql <<'EOF'\nselect 1;\nEOF`],
    ["a bare psql -f before a heredoc", `psql -f <<'EOF'\nselect 1;\nEOF`],
    ["a psql -f - followed by a bare -f before a heredoc", `psql -f - -f <<'EOF'\nselect 1;\nEOF`],
    ["a duckdb -f - before a heredoc", `duckdb -f - <<'EOF'\nselect 1;\nEOF`],
    ["a fish -C init command named c", `fish -Cc 'echo hi'`],
    ["a zsh -o name with a c, before a script file", `zsh -onoclobber script.zsh`],
    ["a shell whose -c has no script, before a heredoc", `sh -c -- <<'EOF'\necho hi\nEOF`],
    [
      "a shell whose -c has only trailing options before a heredoc",
      `sh -c -e <<'EOF'\necho hi\nEOF`,
    ],
    [
      "a shell whose -co option has no script after its option value",
      `bash -co pipefail <<'EOF'\necho hi\nEOF`,
    ],
    [
      "a shell with a GNU long option after -c",
      `bash -c --rcfile /dev/null "python3 -c 'print(1)'"`,
    ],
    ["a shell with a GNU long option after -s", `bash -s --norc prod <<'EOF'\necho hi\nEOF`],
    ["a zsh -o option name containing s", `zsh -oshwordsplit run.sh <<'EOF'\necho hi\nEOF`],
    ["a ksh -o option name containing c", `ksh -onoclobber run.sh`],
    ["a shell clearing -s with +s", `dash -s +s run.sh <<'EOF'\necho hi\nEOF`],
    ["a heredoc `cat` sends to stdout while stderr goes to a file", `cat 2>log.ts <<'EOF'\nx\nEOF`],
    ["arguments after a bun script", `bun run dev -p 3000`],
    ["arguments after a PowerShell script file", `pwsh ./build.ps1 -c Release`],
    ["a zsh script file after `-b` ends options", `zsh -b -c 'echo hi'`],
    ["an unparsable arithmetic substitution", `echo $(( $(python3 -c 'print(1)' | ) ))`],
  ])("finds nothing for %s", (_case, command) => {
    expect(scriptsOf(command)).toEqual([]);
  });
});

describe("withEmbeddedScripts", () => {
  function tokenize(text: string, language: string) {
    if (language === "unknown") throw new Error("Language not found");
    let lineStart = 0;
    return text.split(/\r?\n/u).map((line) => {
      const tokens = [...line.matchAll(/\S+|\s+/gu)].map((match) => ({
        content: match[0],
        offset: lineStart + match.index,
        color: language,
      }));
      lineStart +=
        line.length + (text.slice(lineStart + line.length).match(/^\r?\n/u)?.[0].length ?? 0);
      return tokens;
    });
  }

  function colorsOf(code: string, scripts = embeddedScripts(code)) {
    const lines = withEmbeddedScripts(code, tokenize(code, "shellscript"), scripts, tokenize);
    expect(lines.map((line) => line.map((token) => token.content).join("")).join("\n")).toBe(
      code.replaceAll("\r\n", "\n"),
    );
    return lines.flat().map((token) => [token.content, token.color]);
  }

  it("colors each nested script with its own grammar, keeping the text", () => {
    expect(colorsOf(`bash -lc "python3 -c 'print(1)'"`)).toEqual([
      [`bash -lc "python3 -c '`, "shellscript"],
      ["print(1)", "python"],
      [`'"`, "shellscript"],
    ]);
  });

  it("keeps the surrounding colors where a grammar is missing", () => {
    const code = "cat > x.ts <<'EOF'\r\nbody\r\nEOF";
    const [script] = embeddedScripts(code);
    const characterColors = (scripts: ReturnType<typeof embeddedScripts>) =>
      colorsOf(code, scripts).flatMap(([content, color]) => [...content!].map(() => color));
    expect(characterColors([{ ...script!, language: "unknown" }])).toEqual(characterColors([]));
  });
});
