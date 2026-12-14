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
- Ready after ~48 s on a fresh world; AMP tails `logs_net.txt` for `listenning on 0.0.0.0:14804`.
- Closing the window (WM_CLOSE) saves and exits in ~4 s. About 1.8 GB RAM.

## Still to test in AMP
1. SteamCMD anonymous download of app 749070, branch "testers".
2. Whether the server app (749070) behaves like the game exe (relaunch, data folder).
3. Wine: start under xvfb-run; Wine user folder is drive_c/users/amp.
4. Linux stop: OS_CLOSE sends SIGINT, which may kill without saving. Autosave defaults to 15 min as a safety net.
5. Player join/leave lines in logs_net.txt for Console.UserJoinRegex.
6. Game Speed Preset values other than 2.
- AMP 3 in a container did not pick up `logs_net.txt` through `TailLogFilePath` (the game re-creates the file on each start). Under Wine the game's stdout does reach AMP's console, so the ready check also accepts the stdout line `Entering main loop.`; the server starts listening a few seconds after it.
- CPU: the first run used ~43% of the whole host (dozens of threads) because the game renders frames under Wine/Xvfb with Mesa's software renderer, which starts one thread per CPU. The template sets `LP_NUM_THREADS=2` to cap the renderer's threads. Do NOT pass `-minmode`/`-noshaders` on Linux: with them the GameMaker main thread stops ticking and the game's own watchdog kills it after 300 s ("main GM thread is unresponsive"), so players can't join.
