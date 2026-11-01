# Code signing the Windows installer

Unsigned installers trigger Windows SmartScreen ("Windows protected your PC") and some anti-virus heuristics. The
build is already wired for signing: electron-builder signs `TradeMax-Setup-x.y.z.exe` (and the app exe and the
uninstaller) automatically when a certificate is provided through environment variables — no code change needed.

## What Petronous Ltd needs to buy (one of)

| Option | Cost (approx.) | SmartScreen | Notes |
|---|---|---|---|
| Microsoft **Azure Trusted Signing** | ≈ US$10 / month | builds reputation quickly | cloud signing; needs an Azure subscription and company identity validation |
| **OV** code-signing certificate (Sectigo, DigiCert, SSL.com…) | ≈ US$200–400 / year | warning fades as downloads build reputation | since 2023 delivered on a hardware token / cloud HSM |
| **EV** code-signing certificate | ≈ US$300–600 / year | trusted immediately | hardware token / cloud HSM |

The certificate must be issued to Petronous Ltd (company verification takes a few days).

## Signing a release (OV / EV certificate exported as .pfx, or a token / HSM)

```powershell
$env:CSC_LINK = "C:\secure\petronous-codesign.pfx"   # or base64 of the .pfx
$env:CSC_KEY_PASSWORD = "<pfx password>"              # never commit; set per shell
npm run dist:win
```

For a hardware token / cloud HSM, set `win.signtoolOptions.certificateSubjectName` (or `certificateSha1`) in
`package.json` → `build` instead of CSC_LINK. For Azure Trusted Signing use electron-builder's `win.azureSignOptions`
(endpoint, certificateProfileName, codeSigningAccountName) and sign in with `az login` before building.

Check: right-click the installer → Properties → Digital Signatures shows "Petronous Ltd".
Keep the certificate and password out of the repository and out of logs.
