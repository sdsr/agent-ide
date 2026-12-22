# WebView2 SDK (vendored)

The app's own window (`installer/Window.cs` → `window\Ai-De.Window.exe`) uses these files from the NuGet package
[Microsoft.Web.WebView2 1.0.4402.50](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.4402.50)
(package sha256 `ce932a5fc2e49a050839434eec3d31f8ff0b7cb8e2ffcc79cb541b256f4b1f2b`):

| File | From the package | sha256 |
|---|---|---|
| Microsoft.Web.WebView2.Core.dll | `lib/net462/` | `e0d7ce1a7cd11f5ba3ca15986eef8fee405b40b72aa69d0fa98030baa910b9e7` |
| Microsoft.Web.WebView2.WinForms.dll | `lib/net462/` | `8427511721a4cb7ada8d0e4466a46ef34106a20f9dfdf51f3ff0b12d969ec494` |
| WebView2Loader.dll | `runtimes/win-x64/native/` | `aab9cedc175f7c4173a864e4d8b5708ccde7a2bd5fd07ea7365e85944e6aaff3` |
| LICENSE.txt, NOTICE.txt | package root | |

All three DLLs carry a valid Microsoft Corporation Authenticode signature. `scripts/release.mjs` checks these hashes
before it builds, and ships LICENSE.txt and NOTICE.txt beside the DLLs. The WebView2 Runtime itself is not bundled:
Windows 11 has it, and the app opens an Edge window instead where it is missing.

To move to another SDK version, replace the files from the new package and update the hashes here and in
`scripts/release.mjs`.
