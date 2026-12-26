package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

//go:embed payload/*
var payload embed.FS

const (
	appPage    = "https://krz4czy.github.io/skaner-3d/"
	colmapVer  = "4.2.1"
	openmvsVer = "v2.4.0"
	pythonVer  = "3.12.8"
	listenPort = "8787"
	userAgent  = "Skaner3D-launcher"
)

func main() {
	setupConsole()
	if runtime.GOOS != "windows" {
		fmt.Println("Ten launcher jest przeznaczony dla Windows.")
	}

	root := dataDir()
	must(os.MkdirAll(root, 0755))
	logf("Folder roboczy: %s", root)

	if len(os.Args) > 1 && os.Args[1] == "--autostart" {
		must(enableAutostart())
		fmt.Println("Dodano autostart Skanera 3D.")
	}

	must(extractPayload(filepath.Join(root, "backend")))
	must(ensureVCRuntime(root))
	must(ensurePython(root))
	must(ensureColmap(root))
	must(ensureOpenMVS(root))
	must(ensurePackages(root))
	if err := smokeColmap(root); err != nil {
		logf("COLMAP nie startuje (%v). Ponawiam instalację Visual C++.", err)
		_ = installVCRuntime(root)
	}
	if err := smokeColmap(root); err != nil {
		logf("COLMAP nadal nie startuje (%v). Próbuję wersji bez CUDA.", err)
		must(ensureColmapFlavor(root, "nocuda"))
		must(smokeColmap(root))
	}

	started := false
	var cmd *exec.Cmd
	if healthOK() {
		logf("Backend już działa.")
	} else {
		cmd = startServer(root)
		must(cmd.Start())
		started = true
		if err := waitHealth(); err != nil {
			fmt.Println("Backend nie wstał:", err)
			os.Exit(1)
		}
	}

	logf("Backend odpowiada na http://127.0.0.1:%s. Uruchamiam Tailscale…", listenPort)
	publicURL := startTailscale()
	link := appPage
	if publicURL != "" {
		link = appPage + "?backend=" + url.QueryEscape(publicURL)
	}
	fmt.Println()
	fmt.Println("Skaner 3D działa.")
	if publicURL != "" {
		fmt.Println("Adres backendu:", publicURL)
	} else {
		fmt.Println("Telefon nie dostanie jeszcze adresu HTTPS. Popraw Tailscale według komunikatu powyżej i uruchom Skaner3D.exe ponownie.")
		fmt.Println("Lokalnie backend słucha na http://127.0.0.1:" + listenPort)
	}
	fmt.Println("Link dla telefonu:")
	fmt.Println(link)
	copyClipboard(link)
	printQR(filepath.Join(root, "python", "python.exe"), link)
	fmt.Println()
	fmt.Println("Zostaw to okno otwarte. Zamknięcie zatrzyma rekonstrukcję.")
	fmt.Println("Autostart: uruchom Skaner3D.exe --autostart")
	if started && cmd != nil {
		_ = cmd.Wait()
		return
	}
	select {}
}

func dataDir() string {
	base := os.Getenv("LOCALAPPDATA")
	if base == "" {
		base = "."
	}
	return filepath.Join(base, "Skaner3D")
}

func extractPayload(dest string) error {
	if err := os.MkdirAll(dest, 0755); err != nil {
		return err
	}
	entries, err := payload.ReadDir("payload")
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		data, err := payload.ReadFile("payload/" + entry.Name())
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(dest, entry.Name()), data, 0644); err != nil {
			return err
		}
	}
	for _, name := range []string{"server.py", "pipeline.py", "meshutil.py", "requirements.txt"} {
		if !fileExists(filepath.Join(dest, name)) {
			return fmt.Errorf("w launcherze brakuje pliku backendu: %s", name)
		}
	}
	return nil
}

func ensureVCRuntime(root string) error {
	system32 := filepath.Join(os.Getenv("SystemRoot"), "System32")
	needed := []string{"vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll", "msvcp140_2.dll", "vcomp140.dll"}
	missing := false
	for _, name := range needed {
		if !fileExists(filepath.Join(system32, name)) {
			missing = true
			break
		}
	}
	if !missing {
		return nil
	}
	return installVCRuntime(root)
}

func installVCRuntime(root string) error {
	logf("Dokładam biblioteki Visual C++ z oficjalnego instalatora Microsoft…")
	installer := filepath.Join(root, "vc_redist.x64.exe")
	if !fileExists(installer) {
		if err := download("https://aka.ms/vs/17/release/vc_redist.x64.exe", installer); err != nil {
			return err
		}
	}
	cmd := exec.Command(installer, "/install", "/quiet", "/norestart")
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	err := cmd.Run()
	if err == nil {
		return nil
	}
	if exit, ok := err.(*exec.ExitError); ok {
		switch exit.ExitCode() {
		case 1638, 3010:
			return nil
		}
	}
	return fmt.Errorf("nie udało się dołożyć Visual C++ (czasem potrzebne jest uprawnienie administratora): %w", err)
}

func ensurePython(root string) error {
	python := filepath.Join(root, "python", "python.exe")
	if !fileExists(python) {
		logf("Pobieram przenośnego Pythona %s…", pythonVer)
		zipPath := filepath.Join(root, "python-embed.zip")
		embedURL := "https://www.python.org/ftp/python/" + pythonVer + "/python-" + pythonVer + "-embed-amd64.zip"
		if err := download(embedURL, zipPath); err != nil {
			return err
		}
		dir := filepath.Join(root, "python")
		if err := unzip(zipPath, dir); err != nil {
			return err
		}
		if err := writePythonPath(root); err != nil {
			return err
		}
		getPip := filepath.Join(root, "get-pip.py")
		if err := download("https://bootstrap.pypa.io/get-pip.py", getPip); err != nil {
			return err
		}
		cmd := exec.Command(python, getPip, "--no-warn-script-location")
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		if err := cmd.Run(); err != nil {
			return err
		}
	}
	// Existing installs keep the old ._pth, which hides backend\ from imports.
	return writePythonPath(root)
}

func writePythonPath(root string) error {
	dir := filepath.Join(root, "python")
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	backend, err := filepath.Abs(filepath.Join(root, "backend"))
	if err != nil {
		return err
	}
	pth := filepath.Join(dir, "python312._pth")
	return os.WriteFile(pth, []byte(pythonPthContent(backend)), 0644)
}

func pythonPthContent(backend string) string {
	return "python312.zip\n.\nLib\\site-packages\n" + backend + "\nimport site\n"
}

func ensurePackages(root string) error {
	req := filepath.Join(root, "backend", "requirements.txt")
	sum, err := fileSHA256(req)
	if err != nil {
		return err
	}
	marker := filepath.Join(root, "python", "packages.ok")
	if data, err := os.ReadFile(marker); err == nil && strings.TrimSpace(string(data)) == sum {
		return nil
	}
	logf("Instaluję biblioteki Pythona…")
	python := filepath.Join(root, "python", "python.exe")
	cmd := exec.Command(python, "-m", "pip", "install", "--disable-pip-version-check", "--only-binary=:all:", "-r", req)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		return err
	}
	return os.WriteFile(marker, []byte(sum), 0644)
}

func ensureColmap(root string) error {
	if findFile(filepath.Join(root, "colmap"), "colmap.exe") != "" {
		return nil
	}
	flavor := "nocuda"
	if nvidiaPresent() {
		flavor = "cuda"
		logf("Wykryto kartę NVIDIA — pobieram COLMAP z CUDA.")
	} else {
		logf("Brak NVIDIA — pobieram COLMAP bez CUDA, rekonstrukcja pójdzie na CPU.")
	}
	return ensureColmapFlavor(root, flavor)
}

func ensureColmapFlavor(root, flavor string) error {
	downloadURL := fmt.Sprintf("https://github.com/colmap/colmap/releases/download/%s/colmap-x64-windows-%s.zip", colmapVer, flavor)
	zipPath := filepath.Join(root, "colmap.zip")
	if err := download(downloadURL, zipPath); err != nil {
		return err
	}
	_ = os.RemoveAll(filepath.Join(root, "colmap"))
	if err := unzip(zipPath, filepath.Join(root, "colmap")); err != nil {
		return err
	}
	if findFile(filepath.Join(root, "colmap"), "colmap.exe") == "" {
		return fmt.Errorf("w paczce COLMAP nie ma colmap.exe")
	}
	return nil
}

func smokeColmap(root string) error {
	exe := findFile(filepath.Join(root, "colmap"), "colmap.exe")
	if exe == "" {
		return fmt.Errorf("brak colmap.exe")
	}
	cmd := exec.Command(exe, "-h")
	cmd.Env = append(os.Environ(), serverEnv(root)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func ensureOpenMVS(root string) error {
	if findFile(filepath.Join(root, "openmvs"), "DensifyPointCloud.exe") != "" {
		return nil
	}
	logf("Pobieram OpenMVS…")
	downloadURL := "https://github.com/cdcseacave/openMVS/releases/download/" + openmvsVer + "/OpenMVS_Windows_x64.zip"
	zipPath := filepath.Join(root, "openmvs.zip")
	if err := download(downloadURL, zipPath); err != nil {
		return err
	}
	if err := unzip(zipPath, filepath.Join(root, "openmvs")); err != nil {
		return err
	}
	if findFile(filepath.Join(root, "openmvs"), "DensifyPointCloud.exe") == "" {
		return fmt.Errorf("w paczce OpenMVS nie ma DensifyPointCloud.exe")
	}
	return nil
}

func nvidiaPresent() bool {
	cmd := exec.Command("nvidia-smi", "-L")
	out, err := cmd.CombinedOutput()
	return err == nil && strings.Contains(string(out), "GPU")
}

func startServer(root string) *exec.Cmd {
	backend := filepath.Join(root, "backend")
	python := filepath.Join(root, "python", "python.exe")
	cmd := exec.Command(python, filepath.Join(backend, "server.py"))
	cmd.Dir = backend
	cmd.Env = append(os.Environ(), serverEnv(root)...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	return cmd
}

func serverEnv(root string) []string {
	dirs := []string{
		filepath.Join(root, "colmap"),
		filepath.Join(root, "colmap", "bin"),
		filepath.Join(root, "openmvs"),
	}
	for _, name := range []string{"colmap.exe", "DensifyPointCloud.exe", "InterfaceCOLMAP.exe", "ReconstructMesh.exe", "RefineMesh.exe"} {
		for _, base := range []string{filepath.Join(root, "colmap"), filepath.Join(root, "openmvs")} {
			if found := findFile(base, name); found != "" {
				dirs = append(dirs, filepath.Dir(found))
			}
		}
	}
	env := []string{
		"SKANER_DATA=" + filepath.Join(root, "data"),
		"SKANER_HOST=127.0.0.1",
		"SKANER_PORT=" + listenPort,
		"SKANER_TOOL_DIRS=" + strings.Join(dirs, string(os.PathListSeparator)),
		"PATH=" + strings.Join(dirs, string(os.PathListSeparator)) + string(os.PathListSeparator) + os.Getenv("PATH"),
	}
	if plugins := findDir(filepath.Join(root, "colmap"), "plugins"); plugins != "" {
		env = append(env, "QT_PLUGIN_PATH="+plugins)
	}
	return env
}

func healthOK() bool {
	client := http.Client{Timeout: 1500 * time.Millisecond}
	resp, err := client.Get("http://127.0.0.1:" + listenPort + "/health")
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	return resp.StatusCode == 200
}

func waitHealth() error {
	for i := 0; i < 60; i++ {
		if healthOK() {
			return nil
		}
		time.Sleep(250 * time.Millisecond)
	}
	return fmt.Errorf("brak odpowiedzi /health")
}

func startTailscale() string {
	logf("Szukam tailscale.exe…")
	tailscale := findTailscale()
	if tailscale == "" {
		fmt.Println("Nie znaleziono tailscale.exe.")
		fmt.Println("Zainstaluj Tailscale z https://tailscale.com/download/windows i zaloguj się.")
		fmt.Println("Sprawdziłem PATH oraz C:\\Program Files\\Tailscale\\tailscale.exe.")
		return ""
	}
	logf("Znaleziono Tailscale: %s", tailscale)

	logf("Czytam stan: tailscale status --json")
	statusOut, statusErr := runTailscale(tailscale, 20*time.Second, "status", "--json")
	if statusErr != nil {
		fmt.Println("Nie udało się odczytać stanu Tailscale.")
		printTailscaleOutput(statusOut)
		fmt.Println(classifyTailscaleFailure(statusOut, statusErr))
		return ""
	}
	state := parseTailscaleStatus([]byte(statusOut))
	logf("Stan Tailscale: %s", state.BackendState)
	if msg := tailscaleStateError(state); msg != "" {
		fmt.Println(msg)
		return ""
	}
	if state.DNSName == "" {
		fmt.Println("Tailscale działa, ale nie podał nazwy DNS tego komputera.")
		fmt.Println("W panelu https://login.tailscale.com/admin/dns włącz MagicDNS, potem uruchom Skaner3D.exe ponownie.")
		return ""
	}
	logf("Nazwa w tailnecie: %s", state.DNSName)
	if state.HTTPSKnown && !state.HTTPSEnabled {
		fmt.Println(httpsDisabledMessage())
		return ""
	}

	attempts := [][]string{
		{"serve", "--yes", "--bg", listenPort},
		{"serve", "--bg", listenPort},
		{"serve", "--yes", "--bg", "--https=443", listenPort},
		{"serve", "--bg", "--https=443", "http://127.0.0.1:" + listenPort},
	}
	var lastOut string
	var lastErr error
	served := false
	for _, args := range attempts {
		logf("Uruchamiam: tailscale %s", strings.Join(args, " "))
		out, err := runTailscale(tailscale, 25*time.Second, args...)
		printTailscaleOutput(out)
		lastOut, lastErr = out, err
		if err == nil {
			served = true
			logf("tailscale serve zakończył się powodzeniem.")
			break
		}
		logf("To polecenie serve nie powiodło się: %v", err)
		if unknownFlag(out, "yes") && containsArg(args, "--yes") {
			continue
		}
		if needsAdmin(out) || httpsDisabled(out) || notLoggedIn(out) || notRunning(out) {
			break
		}
	}
	if !served {
		fmt.Println(classifyTailscaleFailure(lastOut, lastErr))
		return ""
	}

	statusOut, statusErr = runTailscale(tailscale, 20*time.Second, "status", "--json")
	if statusErr == nil {
		if name := dnsName([]byte(statusOut)); name != "" {
			state.DNSName = name
		}
	}
	return "https://" + state.DNSName
}

func runTailscale(exe string, timeout time.Duration, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, args...)
	// A closed stdin stops `tailscale serve` from waiting forever on a hidden y/n prompt.
	cmd.Stdin = bytes.NewReader(nil)
	out, err := cmd.CombinedOutput()
	text := strings.TrimSpace(string(out))
	if ctx.Err() == context.DeadlineExceeded {
		return text, fmt.Errorf("Tailscale nie odpowiedział w ciągu %s", timeout)
	}
	return text, err
}

func printTailscaleOutput(out string) {
	if strings.TrimSpace(out) == "" {
		logf("(Tailscale nic nie wypisał)")
		return
	}
	fmt.Println(out)
}

func findTailscale() string {
	for _, name := range []string{"tailscale.exe", "tailscale"} {
		if path, err := exec.LookPath(name); err == nil && fileExists(path) {
			return path
		}
	}
	var candidates []string
	for _, root := range []string{
		os.Getenv("ProgramFiles"),
		os.Getenv("ProgramFiles(x86)"),
		os.Getenv("ProgramW6432"),
		os.Getenv("LOCALAPPDATA"),
	} {
		if root == "" {
			continue
		}
		candidates = append(candidates,
			filepath.Join(root, "Tailscale", "tailscale.exe"),
			filepath.Join(root, "tailscale.exe"),
		)
	}
	candidates = append(candidates,
		`C:\Program Files\Tailscale\tailscale.exe`,
		`C:\Program Files (x86)\Tailscale\tailscale.exe`,
	)
	for _, candidate := range candidates {
		if fileExists(candidate) {
			return candidate
		}
	}
	return ""
}

type tailscaleStatus struct {
	BackendState string
	DNSName      string
	Online       bool
	HTTPSKnown   bool
	HTTPSEnabled bool
}

func parseTailscaleStatus(statusJSON []byte) tailscaleStatus {
	var raw struct {
		BackendState string   `json:"BackendState"`
		CertDomains  []string `json:"CertDomains"`
		Self         struct {
			DNSName string `json:"DNSName"`
			Online  bool   `json:"Online"`
		} `json:"Self"`
	}
	var state tailscaleStatus
	if err := json.Unmarshal(statusJSON, &raw); err != nil {
		return state
	}
	state.BackendState = raw.BackendState
	state.DNSName = strings.TrimSuffix(raw.Self.DNSName, ".")
	state.Online = raw.Self.Online
	if raw.CertDomains != nil {
		state.HTTPSKnown = true
		state.HTTPSEnabled = len(raw.CertDomains) > 0
	}
	return state
}

func dnsName(statusJSON []byte) string {
	return parseTailscaleStatus(statusJSON).DNSName
}

func tailscaleStateError(state tailscaleStatus) string {
	switch state.BackendState {
	case "NeedsLogin", "NoState":
		return "Tailscale nie jest zalogowany. Otwórz aplikację Tailscale, zaloguj się, potem uruchom Skaner3D.exe ponownie."
	case "NeedsMachineAuth":
		return "To urządzenie czeka na zatwierdzenie w Tailscale. Wejdź na https://login.tailscale.com/admin/machines i zatwierdź komputer."
	case "Stopped":
		return "Tailscale jest zatrzymany. Otwórz aplikację Tailscale z menu Start, połącz ją, potem uruchom Skaner3D.exe ponownie."
	case "Starting":
		return "Tailscale jeszcze się uruchamia. Poczekaj chwilę i uruchom Skaner3D.exe ponownie."
	}
	if state.BackendState != "" && state.BackendState != "Running" {
		return "Tailscale nie jest gotowy (stan: " + state.BackendState + "). Otwórz aplikację Tailscale i sprawdź, czy jest połączona."
	}
	if state.BackendState == "Running" && !state.Online {
		return "Tailscale jest uruchomiony, ale ten komputer jest offline. Sprawdź internet i połączenie Tailscale."
	}
	return ""
}

func classifyTailscaleFailure(out string, err error) string {
	switch {
	case httpsDisabled(out):
		return httpsDisabledMessage()
	case needsAdmin(out):
		return "Tailscale serve wymaga zgody administratora. Zamknij to okno, kliknij Skaner3D.exe prawym przyciskiem i wybierz „Uruchom jako administrator”."
	case notLoggedIn(out):
		return "Tailscale nie jest zalogowany. Otwórz aplikację Tailscale, zaloguj się, potem uruchom Skaner3D.exe ponownie."
	case notRunning(out):
		return "Tailscale nie jest uruchomiony. Otwórz aplikację Tailscale z menu Start i poczekaj, aż będzie połączony."
	case err != nil && strings.Contains(err.Error(), "nie odpowiedział"):
		return "Tailscale serve czekał na potwierdzenie i został przerwany. Jeśli w przeglądarce otworzyła się strona Tailscale, zatwierdź ją. Jeśli nie, włącz HTTPS w https://login.tailscale.com/admin/dns i uruchom Skaner3D.exe ponownie."
	default:
		if err != nil {
			return "Nie udało się włączyć tailscale serve: " + err.Error()
		}
		return "Nie udało się włączyć tailscale serve."
	}
}

func httpsDisabledMessage() string {
	return "W tailnecie wyłączone są certyfikaty HTTPS, więc iPhone nie połączy się przez adres https://….ts.net.\n" +
		"Włącz je tak:\n" +
		"1. Otwórz https://login.tailscale.com/admin/dns\n" +
		"2. Włącz MagicDNS, jeśli jest wyłączone.\n" +
		"3. W sekcji HTTPS Certificates kliknij Enable HTTPS i potwierdź, że nazwy urządzeń trafią do publicznego rejestru.\n" +
		"Potem uruchom Skaner3D.exe ponownie."
}

func httpsDisabled(out string) bool {
	text := strings.ToLower(out)
	return strings.Contains(text, "https is not enabled") ||
		strings.Contains(text, "https cert") ||
		strings.Contains(text, "does not support getting tls certs") ||
		strings.Contains(text, "no https") ||
		strings.Contains(text, "enable https")
}

func needsAdmin(out string) bool {
	text := strings.ToLower(out)
	return strings.Contains(text, "access denied") ||
		strings.Contains(text, "administrator") ||
		strings.Contains(text, "requires elevation") ||
		strings.Contains(text, "must be run as")
}

func notLoggedIn(out string) bool {
	text := strings.ToLower(out)
	return strings.Contains(text, "logged out") ||
		strings.Contains(text, "needslogin") ||
		strings.Contains(text, "not logged in")
}

func notRunning(out string) bool {
	text := strings.ToLower(out)
	return strings.Contains(text, "failed to connect to local tailscale") ||
		strings.Contains(text, "tailscaled is not running") ||
		strings.Contains(text, "is tailscale running")
}

func unknownFlag(out, flag string) bool {
	text := strings.ToLower(out)
	return strings.Contains(text, "flag provided but not defined") && strings.Contains(text, flag)
}

func containsArg(args []string, want string) bool {
	for _, arg := range args {
		if arg == want {
			return true
		}
	}
	return false
}

func printQR(python, link string) {
	script := "import segno,sys; segno.make(sys.argv[1], error='m').terminal(compact=True)"
	cmd := exec.Command(python, "-c", script, link)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	_ = cmd.Run()
}

func copyClipboard(text string) {
	cmd := exec.Command("cmd", "/c", "clip")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return
	}
	if err := cmd.Start(); err != nil {
		return
	}
	_, _ = io.WriteString(stdin, text)
	_ = stdin.Close()
	_ = cmd.Wait()
	fmt.Println("Link został skopiowany do schowka. Wklej go na iPhonie.")
}

func enableAutostart() error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	startup := filepath.Join(os.Getenv("APPDATA"), "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "Skaner3D.cmd")
	body := "@echo off\r\nstart \"\" \"" + exe + "\"\r\n"
	return os.WriteFile(startup, []byte(body), 0644)
}

func download(rawURL, dest string) error {
	logf("Pobieram %s", rawURL)
	client := &http.Client{Timeout: 45 * time.Minute}
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", userAgent)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("pobieranie nie powiodło się: %s", resp.Status)
	}
	tmp := dest + ".part"
	file, err := os.Create(tmp)
	if err != nil {
		return err
	}
	var written int64
	buf := make([]byte, 256*1024)
	lastPrint := time.Now()
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if _, err := file.Write(buf[:n]); err != nil {
				file.Close()
				return err
			}
			written += int64(n)
			if time.Since(lastPrint) > 800*time.Millisecond {
				if resp.ContentLength > 0 {
					fmt.Printf("  %.1f / %.1f MB\n", float64(written)/1e6, float64(resp.ContentLength)/1e6)
				} else {
					fmt.Printf("  %.1f MB\n", float64(written)/1e6)
				}
				lastPrint = time.Now()
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			file.Close()
			return readErr
		}
	}
	if err := file.Close(); err != nil {
		return err
	}
	fmt.Printf("  pobrano %.1f MB\n", float64(written)/1e6)
	_ = os.Remove(dest)
	return os.Rename(tmp, dest)
}

func unzip(src, dest string) error {
	reader, err := zip.OpenReader(src)
	if err != nil {
		return err
	}
	defer reader.Close()
	if err := os.MkdirAll(dest, 0755); err != nil {
		return err
	}
	cleanDest := filepath.Clean(dest)
	for _, file := range reader.File {
		target := filepath.Join(dest, filepath.FromSlash(file.Name))
		cleanTarget := filepath.Clean(target)
		if cleanTarget != cleanDest && !strings.HasPrefix(cleanTarget, cleanDest+string(os.PathSeparator)) {
			return fmt.Errorf("niebezpieczna ścieżka w archiwum")
		}
		if file.FileInfo().IsDir() {
			_ = os.MkdirAll(target, 0755)
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
			return err
		}
		in, err := file.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0644)
		if err != nil {
			in.Close()
			return err
		}
		_, err = io.Copy(out, in)
		in.Close()
		out.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

func findFile(root, name string) string {
	var found string
	_ = filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return nil
		}
		if strings.EqualFold(info.Name(), name) {
			found = path
			return io.EOF
		}
		return nil
	})
	return found
}

func findDir(root, name string) string {
	var found string
	_ = filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil || !info.IsDir() {
			return nil
		}
		if strings.EqualFold(info.Name(), name) {
			found = path
			return io.EOF
		}
		return nil
	})
	return found
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func fileSHA256(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}

func logf(format string, args ...any) {
	fmt.Printf(format+"\n", args...)
}

func must(err error) {
	if err != nil {
		fmt.Println("Błąd:", err)
		fmt.Println("Naciśnij Enter, aby zamknąć.")
		_, _ = fmt.Scanln()
		os.Exit(1)
	}
}
