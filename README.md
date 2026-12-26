# Ymir AMP template (draft, not yet tested in AMP)

CubeCoders AMP Generic-module template for the Ymir dedicated server (Steam app 749070), including the New Dawn beta ("testers" branch).

## Use in AMP
Add this repo as a configuration repository: `melchior113/ymir-amp-template:main`, click Fetch, refresh the browser, then create a new instance/shard and pick "Ymir".

## How it runs
- Windows-only server. On Linux it runs under Wine + Xvfb in the `cubecoders/ampbase:wine-stable` container (ContainerPolicy RecommendedOnLinux).
- Launch: `Ymir.exe -server -save "<name>" -noaudio`. No stdout; opens a window titled "Ymir Server".
- Outside Steam the exe relaunches itself through Steam; the template writes `steam_appid.txt` to stop that.
- Data root is `%LOCALAPPDATA%\Ymir` (saves\<name>\, cache\logs\game_<name>\), not the game folder. The template keeps it in a real folder `<basedir>/ymirdata` and points `AppData\Local\Ymir` (in the Wine prefix, or on Windows if not already present) at it, because AMP 3 refuses config paths that go through a link out of the shard.
- `ymir.dll` and the DarkRift networking DLLs are .NET Framework 4.8. Under Wine they need Wine Mono, so the Linux install downloads the Mono version that matches the container's Wine (from GitHub) and installs it into the prefix. Without it the server crashes at "initializing logs system" (mscoree assertion).
- Port 14804 TCP+UDP. Outbound UDP to games.ymir-online.com:54799.
- Ready only when the game's network server starts (`[starting networking server id 1 listenning on 0.0.0.0:14804.]`). The earlier `listenning to port 14804` line appears within seconds but players can't join until the world is built and loaded.
- Closing the window (WM_CLOSE) saves and exits in ~4 s. About 1.8 GB RAM.

## Discord panel bot (optional)

The shard's **Discord** tab turns on a small bot that runs next to the game
(`discord-bot/` in this repo; AMP writes it to `ymir-discord/` in the server
folder). It keeps one panel message in a channel, drawn as an old-school ANSI
screen: state, players, game version, preset, speed, uptime and whether Steam
has a newer build. Buttons:

- **Restart**: after a confirmation, the start script saves and closes the
  game (like a stop) and ends the run with a non-zero code. That is not a stop
  from AMP, so AMP's automatic restart, or else the 15-minute schedule, starts
  the shard again; the start script backs up the save before loading.
- **Update**: only offered when Steam has a newer build. Uses the existing
  "update pending" hand-over: the game saves and closes, and the 15-minute AMP
  schedule runs Stop, Update, Start.
- **Refresh**: redraws the panel.

The bot needs no AMP login: it asks the start script (signal USR2 plus the
file `ymirdata/discord/request`). Both actions are refused unless the game's
network log shows the server is up (never during a world build or load or
while an update is pending), have an optional cooldown between presses (off by default), and can be
limited to one Discord role.

Setup:
1. Discord Developer Portal: New Application > Bot > Reset Token (copy it).
   Turn **Public Bot** off. Invite it with the OAuth2 URL generator using the
   `bot` and `applications.commands` scopes and the permissions View Channel,
   Send Messages, Embed Links and Read Message History.
2. Shard > Configuration > Discord: enable, paste the bot token, set the
   channel and the role. Restart the shard.

Node.js 18+ is used if the container has it; otherwise the start script
downloads a pinned Node build once (SHA-256 checked) into
`ymirdata/discord/node`. Bot log: `ymirdata/discord/bot.log`. Player count is
the number of established TCP connections to the game port.

## Still to test in AMP
1. SteamCMD anonymous download of app 749070, branch "testers".
2. Whether the server app (749070) behaves like the game exe (relaunch, data folder).
3. Wine: start under xvfb-run; Wine user folder is drive_c/users/amp.
4. Linux stop: OS_CLOSE sends SIGINT, which may kill without saving. Autosave defaults to 15 min as a safety net.
5. Player join/leave lines in logs_net.txt for Console.UserJoinRegex.
6. Game Speed Preset values other than 2.
- AMP 3 in a container did not pick up `logs_net.txt` through `TailLogFilePath` (the game re-creates the file on each start). Under Wine the game's stdout (including the net log lines) does reach AMP's console, so the ready check matches those.
- New-nation cooldown: Ymir blocks a player from making a new nation for a while after their last spawn (hard-coded, grows with respawns). To clear it at every server start, create an empty file `ymirdata/clear-respawn-cooldown` in the server folder; `ymir-run.sh` then sets each player's saved last-spawn time to 2020-01-01 before the game loads (logged in `ymir-run.log`). A blocked player just needs a restart. Only the save named after `-save` is touched; keep backups in `ymirdata/save-backups/`, not in `saves/`.
- Known v1.0.0.72 crash: the game sometimes saves a half-made territory 65000 (`res_65000.ydi`, `territ_trade_65000.ydi` without `territ_65000.ydi`) and then crashes on every start while loading it. `ymir-run.sh` moves such files to `ymirdata/save-backups/` before launching.
- Updates only download files; they no longer start the game. A start-then-stop during an update (v1.0.0.72, 2026-12-15) stopped the game mid-load and it saved a half-made territory, which crashed every later start until the pre-update backup was restored.
- CPU: on a NEW world the server spends about 19 minutes building it (landmass, lakes, rivers). The game does that work on the GPU, which under Wine/Xvfb is Mesa's software renderer, so it uses ~43% of a 72-thread host for that time. After the build the server settles at ~9%. Let the first start run until the world is built and saved (the log stops showing `FIRST EXECUTION: GAME INITIALIZING`); stopping it earlier makes it roll a new world next start. Do NOT try to cut the build with `-minmode`, `-noshaders`, `LP_NUM_THREADS` or a container CPU limit: they only slow the build, and the game's 300 s watchdog ("main GM thread is unresponsive") kills it. A smaller Xvfb screen makes no difference.
- Stopping on Linux: the shard runs `ymir-run.sh`, which starts the game under Xvfb + Wine. AMP stops it by typing `ymir-stop` into the console (ExitMethod String, STDIO console); the script then asks the game to close (`wine taskkill` without /F sends WM_CLOSE), and the game saves the world before exiting (~5 s). Typing `stop` in the AMP console does the same. Before this, AMP's stop killed Xvfb and the game lost everything since its last autosave (60 min on a persistent world). The script logs to `ymir-run.log` in the server folder.
- Save backups: every start copies the save to `ymirdata/save-backups/auto/<save>_<date-time>` first (newest 14 kept). Because updates only run while the server is stopped, this also keeps the save from just before each update. A crash-loop guard refuses to start after more than 6 starts in 30 minutes (delete `ymirdata/.recent-starts` to clear it).
- Automatic updates (optional): create a file `ymirdata/auto-update`. Every 15 minutes `ymir-run.sh` compares the installed build with the newest build of the same Steam branch (api.steamcmd.net). When Steam has a newer one, the game saves and closes, and until a different build is installed later starts do not launch the game: the shard sits in "running, not ready" (gives up after 45 min). Pair it with one AMP schedule on the shard at :09/:24/:39/:54: if State is RunningNotReady then Stop, Update, Start; else if State is Stopped then Start. That Start is refused if someone stopped the server from AMP on purpose (more than 2 minutes earlier), so manual stops stay stopped. Typing `ymir-update` in the console closes the game for an update right away. A daily schedule (if State is RunningReady: Stop, Update, Start) restarts and updates once a day.
