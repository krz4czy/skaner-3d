# Skaner 3D

Aplikacja na iPhone’a (Safari) do skanowania małych części, na przykład wirnika albo stojana 5–15 cm, pod druk na Elegoo Neptune 4 Plus.

Telefon zbiera zdjęcia z aparatu tylnego. Czujnika TrueDepth przeglądarka nie udostępnia. Rekonstrukcja COLMAP + OpenMVS działa na Twoim komputerze z Windows.

Aplikacja: [https://krz4czy.github.io/skaner-3d/](https://krz4czy.github.io/skaner-3d/)

Wdrożenie idzie przez GitHub Actions po zmianie na `main`.

## Co zrobić, żeby rekonstrukcja działała

1. Na komputerze z Windows uruchom **jeden plik**: [Skaner3D.exe](https://github.com/krz4czy/skaner-3d/releases/latest/download/Skaner3D.exe).  
   Jeśli wydanie jeszcze się nie zbudowało, uruchom `Skaner3D.bat` z tego repozytorium.
2. Pierwsze uruchomienie samo pobiera przenośnego Pythona, COLMAP i OpenMVS. Jeśli brakuje bibliotek Visual C++, launcher pobiera oficjalny instalator Microsoft. Docker nie jest potrzebny.
3. Jeśli jest karta NVIDIA, launcher bierze COLMAP z CUDA. Gdy ta wersja nie wstanie, schodzi na COLMAP bez CUDA. Gęsta siatka na komputerze bez CUDA liczy się w OpenMVS na CPU.
4. Tailscale musi być już zainstalowany i zalogowany na komputerze oraz na iPhonie, w tej samej sieci.
5. Launcher sam włącza `tailscale serve`, pokazuje adres `https://komputer.tailnet.ts.net`, kopiuje link aplikacji z `?backend=` i rysuje kod QR.
6. Otwórz ten link na iPhonie. Adres backendu zapisze się w ustawieniach. Możesz też wkleić go ręcznie i nacisnąć **Sprawdź połączenie**.

Kolejne uruchomienia tylko startują serwer. Autostart: `Skaner3D.exe --autostart`.

Opcjonalnie, jeśli chcesz wystawić backend poza tailnet: `tailscale funnel --bg 8787`. Funnel jest publiczny, więc używaj go tylko świadomie. Do zwykłej pracy wystarczy `tailscale serve`.

Backend zezwala na zapytania z `https://krz4czy.github.io`.

## Skanowanie

- Obejdź obiekt albo obracaj go na talerzu. Auto-migawka działa co 1,2 s albo co około 12°.
- Wskaźnik pokrycia pokazuje 3 wysokości i sektory kierunku, na podstawie orientacji telefonu. Na iPhonie trzeba zezwolić na ruch i orientację.
- Rozmyte klatki są odrzucane. Cel: 40–150 zdjęć.
- Jest ręczna migawka i import z galerii.
- Błyszczący metal pokryj matowym sprayem, światło trzymaj równe, pod spód daj fakturowane tło.

### Dwa obiektywy iPhone’a 16 Plus

Safari na iOS nie utrzymuje naraz dwóch strumieni `getUserMedia` z różnych aparatów. Otwarcie drugiego aparatu kończy pierwszy. Aplikacja sprawdza to przy starcie i przełącza `deviceId` między obiektywem głównym a ultraszerokokątnym. Co trzecie przyjęte zdjęcie idzie z ultraszerokiego. Zdjęcia są zapisywane w folderach `wide` i `ultrawide`, więc COLMAP traktuje je jako osobne kamery.

Ultraszeroki pomaga złapać cały detal i tło. Główny daje więcej szczegółu.

## Skala do druku

W podglądzie wskaż dwa punkty i wpisz prawdziwą długość w milimetrach. STL, OBJ i GLB wychodzą wtedy w milimetrach.

## Ograniczenia

- Jakość zależy od ostrości, światła i tego, czy metal nie błyszczy.
- Na CPU, na 4 rdzeniach, szybki podgląd 14 zdjęć próbnych zajął około 85–100 sekund i dał siatkę rzędu 19 tysięcy trójkątów. Pełne 40–150 zdjęć z iPhone’a, zwłaszcza w wysokiej jakości, trwa wyraźnie dłużej.
- Model nie ma skali, dopóki nie podasz znanego wymiaru.
- GitHub Pages serwuje tylko aplikację. Bez uruchomionego launchera na komputerze da się skanować i zapisywać sesje, ale nie da się zbudować siatki.

## Dla siebie, lokalnie

```bash
npm install
npm run dev
python3 backend/server.py
```

Backend słucha na `127.0.0.1:8787`. Do testu na tym samym komputerze ustaw w aplikacji `http://127.0.0.1:8787`.
