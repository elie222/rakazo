export const IT_MESSAGES: Record<string, string> = {
  // Menus
  "About {name}": "Informazioni su {name}",
  "Check for Updates…": "Verifica aggiornamenti…",
  "Computer Access…": "Accesso al computer…",
  "Revoke Local Computer Access": "Revoca accesso al computer locale",
  "Change Rakazo Server…": "Cambia server Rakazo…",
  "Switch Server": "Cambia server",
  "Open Server in New Window": "Apri server in una nuova finestra",
  "Add Server…": "Aggiungi server…",
  "Hide {name}": "Nascondi {name}",
  "Hide Others": "Nascondi altre",
  "Show All": "Mostra tutte",
  "Menu bar chat": "Chat nella barra dei menu",
  "Show message previews in menu bar": "Mostra anteprime dei messaggi nella barra dei menu",
  Expand: "Espandi",
  "No messages yet": "Ancora nessun messaggio",
  Reply: "Rispondi",
  "Loading…": "Caricamento…",
  "Load more": "Carica altro",
  Unread: "Non letti",
  "Working…": "In corso…",
  "Attach file": "Allega file",
  Remove: "Rimuovi",
  "Send as file": "Invia come file",
  "Skipped {items}": "Saltati {items}",
  "{name} (over {limit})": "{name} (oltre {limit})",
  "{name} (max {count} attachments)": "{name} (max {count} allegati)",
  "This model cannot read images. Choose a model that supports images.":
    "Questo modello non può leggere immagini. Scegli un modello che supporta le immagini.",
  "Could not send the message": "Impossibile inviare il messaggio",
  "Couldn't load conversation": "Impossibile caricare la conversazione",
  "Quick Ask": "Richiesta rapida",
  "Open Rakazo": "Apri Rakazo",
  "Recent Bots": "Bot recenti",
  "{name}, unread": "{name}, non letta",
  "1 unread chat": "1 chat non letta",
  "{count} unread chats": "{count} chat non lette",
  "Quit {name}": "Esci da {name}",
  "Quit and Stop Bots": "Esci e ferma i bot",
  File: "File",
  Exit: "Esci",
  Quit: "Esci",
  Edit: "Modifica",
  Undo: "Annulla",
  Redo: "Ripeti",
  Cut: "Taglia",
  Copy: "Copia",
  "Copy Link Address": "Copia indirizzo link",
  Paste: "Incolla",
  "Paste and Match Style": "Incolla e mantieni stile",
  Delete: "Elimina",
  "Select All": "Seleziona tutto",
  Speech: "Voce",
  "Start Speaking": "Avvia lettura",
  "Stop Speaking": "Interrompi lettura",
  View: "Vista",
  "Actual Size": "Dimensioni reali",
  "Zoom In": "Ingrandisci",
  "Zoom Out": "Riduci",
  "Toggle Full Screen": "Attiva/disattiva schermo intero",
  Window: "Finestra",
  Minimize: "Riduci a icona",
  Zoom: "Ridimensiona",
  Close: "Chiudi",
  "Close Window": "Chiudi finestra",
  "Bring All to Front": "Porta tutto in primo piano",

  // Updates
  "Checking for Updates…": "Verifica aggiornamenti…",
  "Downloading Update…": "Download aggiornamento…",
  "Restart to Update…": "Riavvia per aggiornare…",
  "Installing Update…": "Installazione dell’aggiornamento…",
  "Downloading Rakazo {version}…": "Download di Rakazo {version}…",
  "Rakazo {version} is ready to install.": "Rakazo {version} è pronto per l'installazione.",
  Restart: "Riavvia",
  Later: "Più tardi",
  "Could not install the update.": "Impossibile installare l'aggiornamento.",
  "Could not check for updates.": "Impossibile verificare gli aggiornamenti.",
  "Rakazo is up to date.": "Rakazo è aggiornato.",
  "Version {version}": "Versione {version}",
  "Automatic updates are turned off for this install.":
    "Gli aggiornamenti automatici sono disattivati per questa installazione.",
  "Automatic updates only run in an installed build.":
    "Gli aggiornamenti automatici funzionano solo in una build installata.",
  "No desktop releases are published for this build yet.":
    "Non ci sono ancora versioni desktop pubblicate per questa build.",
  "Move Rakazo to Applications to install updates.":
    "Sposta Rakazo in Applicazioni per installare gli aggiornamenti.",
  "Free up disk space to install updates.":
    "Libera spazio su disco per installare gli aggiornamenti.",
  "This update could not be verified. Reinstall Rakazo from a trusted download.":
    "Impossibile verificare questo aggiornamento. Reinstalla Rakazo da una fonte attendibile.",
  "The update could not be completed. Try again later.":
    "Impossibile completare l'aggiornamento. Riprova più tardi.",
  "Could not reach the update server.": "Impossibile raggiungere il server degli aggiornamenti.",

  // Computer access
  "your voice provider": "il tuo provider vocale",
  "Allow {provider} to control apps when you start Live?":
    "Consentire a {provider} di controllare le app quando avvii il controllo in tempo reale?",
  "{provider} receives your commands as text and can read and control apps, including seeing images of their windows. Audio stays on this Mac unless you turn off local transcription. You can forget this approval in Live control settings.":
    "{provider} riceve i tuoi comandi come testo e può leggere i contenuti delle app, controllarle e vedere immagini delle loro finestre. L’audio resta su questo Mac a meno che tu non disattivi la trascrizione locale. Puoi revocare questa autorizzazione nelle impostazioni del controllo in tempo reale.",
  "{provider} receives your audio and can read and control apps you ask Live to open, including seeing images of their windows. You can forget this approval in Live control settings.":
    "{provider} riceve il tuo audio e può leggere i contenuti delle app che chiedi al controllo in tempo reale di aprire, controllarle e vedere immagini delle loro finestre. Puoi revocare questa autorizzazione nelle impostazioni del controllo in tempo reale.",
  "Live starts with {app} and can switch apps. {provider} receives your audio, window text and images of app windows. This applies to future Live sessions on this device. You can forget this approval in Live control settings.":
    "Il controllo in tempo reale si avvia con {app} e può passare da un’app all’altra. {provider} riceve il tuo audio, il testo delle finestre e immagini delle finestre delle app. Questo vale anche per le future sessioni di controllo in tempo reale su questo dispositivo. Puoi revocare questa autorizzazione nelle impostazioni del controllo in tempo reale.",
  "Allow hands-free Live on this device":
    "Consenti il controllo in tempo reale a mani libere su questo dispositivo",
  "Hands-free Live can switch apps, click and fill empty fields without asking. Nearby voices or misleading screens could trigger actions.":
    "In modalità a mani libere, il controllo in tempo reale può cambiare app, fare clic e compilare campi vuoti senza chiedere conferma. Voci nelle vicinanze o contenuti ingannevoli sullo schermo potrebbero attivare azioni.",
  "Allow and start Live": "Consenti e avvia il controllo in tempo reale",
  "Let your voice provider read and control {app} while you talk?":
    "Consentire al provider vocale di leggere i contenuti di {app} e controllare l’app mentre parli?",
  "It will receive your audio and window text, and may see images of the whole app window.":
    "Riceverà il tuo audio e il testo della finestra e potrà vedere immagini dell’intera finestra dell’app.",
  "Allow your voice provider to read and control apps you switch to during this session, starting with {app}?":
    "Consentire al fornitore vocale di leggere e controllare le app a cui passi durante questa sessione, a partire da {app}?",
  "Live control": "Controllo in tempo reale",
  "Click the app you want to control by voice.":
    "Fai clic sull’app che vuoi controllare con la voce.",
  "Start live control": "Avvia controllo in tempo reale",
  "Allow local computer access?": "Consentire l'accesso al computer locale?",
  "Allow bots to use this computer?": "Consentire ai bot di usare questo computer?",
  "Let a bot browse through this computer?":
    "Consentire a un bot di navigare sul web tramite questo computer?",
  "Approved sites": "Siti autorizzati",
  Cancel: "Annulla",
  Allow: "Consenti",
  "Bots on {host} can run commands, read and change files, and launch apps with your account’s permissions. You can revoke access in Settings.":
    "I bot su {host} possono eseguire comandi, leggere e modificare file e avviare app con i permessi del tuo account. Puoi revocare l'accesso nelle Impostazioni.",
  "Bots on this local instance can run commands, read and change files, and launch apps with your account’s permissions. You can turn it off in Settings.":
    "I bot su questa istanza locale possono eseguire comandi, leggere e modificare file e avviare app con i permessi del tuo account. Puoi disattivarlo nelle Impostazioni.",
  "Local computer access requires an app-managed local instance.":
    "L'accesso al computer locale richiede un'istanza locale gestita dall'app.",
  "Local server is unavailable": "Il server locale non è disponibile",

  // Browser sign-in
  "A sign-in attempt is already active. Cancel it and retry.":
    "Un tentativo di accesso è già in corso. Annullalo e riprova.",
  "Could not open browser sign-in. Close other sign-in attempts and retry.":
    "Impossibile aprire l'accesso nel browser. Chiudi gli altri tentativi di accesso e riprova.",
  "Sign-in callback rejected. Return to Rakazo to retry.":
    "Callback di accesso rifiutato. Torna su Rakazo per riprovare.",
  "You can close this tab and return to Rakazo.":
    "Puoi chiudere questa scheda e tornare su Rakazo.",

  // Setup window
  "Set up Rakazo": "Configura Rakazo",
  "Quit Rakazo": "Esci da Rakazo",
  "Welcome to Rakazo": "Benvenuto in Rakazo",
  "Choose where Rakazo runs.": "Scegli dove eseguire Rakazo.",
  Instance: "Istanza",
  "This computer": "Questo computer",
  "Existing instance": "Istanza esistente",
  "Technical details": "Dettagli tecnici",
  "Setup progress": "Avanzamento configurazione",
  "Server address": "Indirizzo del server",
  Headers: "Intestazioni",
  "Name: value": "Nome: valore",
  "Check connection": "Verifica connessione",
  Continue: "Continua",
  Retry: "Riprova",
  "Getting ready…": "Preparazione…",
  "Downloading Rakazo…": "Download di Rakazo…",
  "Starting Rakazo…": "Avvio di Rakazo…",
  "Almost ready…": "Quasi pronto…",
  "Rakazo is ready.": "Rakazo è pronto.",
  "{size} downloaded": "{size} scaricati",
  "{done} of {total}": "{done} di {total}",
  "Connecting…": "Connessione…",
  "Checking…": "Verifica…",
  "Rakazo answered at {url}.": "Rakazo ha risposto su {url}.",
  "Enter a server address first.": "Inserisci prima l'indirizzo di un server.",
  "Could not save that address.": "Impossibile salvare questo indirizzo.",
  "Could not save that address. Try again.": "Impossibile salvare questo indirizzo. Riprova.",
  "Could not follow the local stack. Try again.": "Impossibile seguire lo stack locale. Riprova.",
  "Could not start the local stack. Try again.": "Impossibile avviare lo stack locale. Riprova.",
  "Could not run the connection check. Try again.":
    "Impossibile eseguire la verifica della connessione. Riprova.",
  "Setup bridge unavailable.": "Bridge di configurazione non disponibile.",
  "Setup could not start. Quit Rakazo and try again.":
    "Impossibile avviare la configurazione. Esci da Rakazo e riprova.",

  // Connecting to a server
  "Enter a server address.": "Inserisci l'indirizzo di un server.",
  "Enter a valid http:// or https:// address.": "Inserisci un indirizzo http:// o https:// valido.",
  "Enter a valid server address. Public servers require HTTPS; a new local instance must use localhost.":
    "Inserisci un indirizzo server valido. I server pubblici richiedono HTTPS; una nuova istanza locale deve usare localhost.",
  "Invalid custom headers": "Intestazioni personalizzate non valide",
  "That address redirects elsewhere. Enter the final Rakazo server address.":
    "Questo indirizzo reindirizza altrove. Inserisci l'indirizzo finale del server Rakazo.",
  "That address did not respond like a Rakazo server.":
    "Questo indirizzo non ha risposto come un server Rakazo.",
  "The server answered with HTTP {status}.": "Il server ha risposto con HTTP {status}.",
  "Timed out reaching that address.": "Tempo scaduto nel raggiungere questo indirizzo.",
  "Nothing is listening at that address yet.":
    "Nessun servizio è ancora in ascolto a questo indirizzo.",
  "That host could not be found.": "Impossibile trovare questo host.",
  "The server's HTTPS certificate was rejected.":
    "Il certificato HTTPS del server è stato rifiutato.",
  "Could not reach that address.": "Impossibile raggiungere questo indirizzo.",
  "A connection attempt is already running.": "Un tentativo di connessione è già in corso.",
  "Could not open that server. {detail}": "Impossibile aprire questo server. {detail}",
  "The server page did not become ready.": "La pagina del server non è diventata pronta.",
  "Page failed to load.": "Impossibile caricare la pagina.",
  "Renderer stopped ({reason}).": "Il renderer si è arrestato ({reason}).",
  "Renderer stopped after load.": "Il renderer si è arrestato dopo il caricamento.",
  "Could not open that server. Renderer stopped.":
    "Impossibile aprire questo server. Il renderer si è arrestato.",
  "Could not open that server. Renderer stopped. The previous instance was restored for the next launch.":
    "Impossibile aprire questo server. Il renderer si è arrestato. L'istanza precedente è stata ripristinata per il prossimo avvio.",
  "Could not open that server. The previous instance was left unchanged.":
    "Impossibile aprire questo server. L'istanza precedente è rimasta invariata.",
  "Could not save setup. The previous instance was restored.":
    "Impossibile salvare la configurazione. L'istanza precedente è stata ripristinata.",
  "Connected, but could not save setup for the next launch. Try Continue again.":
    "Connesso, ma impossibile salvare la configurazione per il prossimo avvio. Riprova con Continua.",
  "The app-managed Rakazo services are not ready. Retry setup.":
    "I servizi Rakazo gestiti dall'app non sono pronti. Riprova la configurazione.",

  // Docker
  "Docker is installed, but Docker Compose is missing. Install Docker Desktop or the docker-compose-plugin.":
    "Docker è installato, ma manca Docker Compose. Installa Docker Desktop o docker-compose-plugin.",
  "Could not check Docker Compose. Check the output below, then retry.":
    "Impossibile verificare Docker Compose. Controlla l'output qui sotto e riprova.",
  "This user cannot access Docker. Add it to the docker group (sudo usermod -aG docker $USER), then sign out and back in.":
    "Questo utente non può accedere a Docker. Aggiungilo al gruppo docker (sudo usermod -aG docker $USER), poi disconnettiti e accedi di nuovo.",
  "The start was interrupted. Retry to continue.":
    "L'avvio è stato interrotto. Riprova per continuare.",
  "Images for {tag} are not published yet. Try again in a few minutes.":
    "Le immagini per {tag} non sono ancora pubblicate. Riprova tra qualche minuto.",
  "Could not bind a local port after retrying. Retry to choose another port.":
    "Impossibile associare una porta locale dopo vari tentativi. Riprova per scegliere un'altra porta.",
  "Docker has no free network address pools. Remove unused Docker networks or expand Docker’s address pools, then retry.":
    "Docker non ha pool di indirizzi di rete disponibili. Rimuovi le reti Docker inutilizzate o amplia i pool di indirizzi di Docker, quindi riprova.",
  "Could not reach the image registry. Check the internet connection, then retry.":
    "Impossibile raggiungere il registro delle immagini. Controlla la connessione Internet e riprova.",
  "Docker stopped answering. Start Docker, then retry.":
    "Docker ha smesso di rispondere. Avvia Docker e riprova.",
  "Docker Compose is missing. Install Docker Desktop or the docker-compose-plugin, then retry.":
    "Manca Docker Compose. Installa Docker Desktop o docker-compose-plugin, quindi riprova.",
  "Downloading Rakazo images failed. Check the output below, then retry.":
    "Download delle immagini di Rakazo non riuscito. Controlla l'output qui sotto e riprova.",
  "Rakazo services did not start. Check the output below, then retry.":
    "I servizi di Rakazo non si sono avviati. Controlla l'output qui sotto e riprova.",
  "The stack started but the web app did not answer. Retry, and check the output below.":
    "Lo stack è stato avviato ma l'app web non ha risposto. Riprova e controlla l'output qui sotto.",
  "Check that the desktop stack’s .env file is readable and no larger than 4 MiB, then retry.":
    "Verifica che il file .env dello stack locale dell’app desktop sia leggibile e non superi i 4 MiB, poi riprova.",
  "Could not prepare the local stack. Retry.": "Impossibile preparare lo stack locale. Riprova.",
  "Could not stop the local stack. Check that Docker is running, then try again.":
    "Impossibile arrestare lo stack locale. Verifica che Docker sia in esecuzione e riprova.",
  "Settings…": "Impostazioni…",
  "New…": "Nuovo…",
  Go: "Vai",
  Back: "Indietro",
  Forward: "Avanti",
  "Next Bot": "Bot successivo",
  "Previous Bot": "Bot precedente",
  "Command Menu…": "Menu comandi…",
  "Toggle Sidebar": "Mostra/nascondi barra laterale",
  "Find…": "Trova…",
  "Search Bots…": "Cerca bot…",
  "The window closed before the app loaded.":
    "La finestra si è chiusa prima del caricamento dell'app.",
  "New Group Chat": "Nuova chat di gruppo",
  "Connect Apps…": "Collega app…",
  "Chat Details": "Dettagli chat",
  Help: "Aiuto",
  "Keyboard Shortcuts": "Scorciatoie da tastiera",
  "Downloading Rakazo failed. Check the internet connection, then retry.":
    "Download di Rakazo non riuscito. Controlla la connessione Internet e riprova.",
  "Could not move your data from Docker. Check the output below, then retry.":
    "Impossibile spostare i tuoi dati da Docker. Controlla l'output qui sotto e riprova.",
  "The computer runtime already running is too old. Update or quit it, then retry.":
    "Il runtime del computer già in esecuzione è troppo vecchio. Aggiornalo o chiudilo, quindi riprova.",
  "Your Rakazo data is in a different computer runtime. Quit the one running, then retry.":
    "I tuoi dati di Rakazo si trovano in un altro runtime del computer. Chiudi quello in esecuzione e riprova.",
  "Run Rakazo without Docker?": "Eseguire Rakazo senza Docker?",
  "Your bots and data move over. Docker is stopped, not removed.":
    "I tuoi bot e i tuoi dati verranno trasferiti. Docker verrà arrestato, non rimosso.",
  Move: "Sposta",
  "Keep Docker": "Mantieni Docker",
  "Nothing to install.": "Nulla da installare.",
  "Your data stays on this computer.": "I tuoi dati restano su questo computer.",
  "Connect to a server you or your team already run.":
    "Connettiti a un server già gestito da te o dal tuo team.",
  "Rakazo needs Docker Desktop to run on this computer.":
    "Rakazo richiede Docker Desktop per funzionare su questo computer.",
  "Rakazo needs Docker to run on this computer.":
    "Rakazo richiede Docker per funzionare su questo computer.",
  "Docker Desktop is a free app that runs Rakazo in the background. Install it and open it once.":
    "Docker Desktop è un'app gratuita che esegue Rakazo in background. Installala e aprila una volta.",
  "Install Docker Engine and start it.": "Installa Docker Engine e avvialo.",
  "Download Docker Desktop": "Scarica Docker Desktop",
  "Install Docker": "Installa Docker",
  "Docker is installed but not running. Open it to continue.":
    "Docker è installato ma non è in esecuzione. Aprilo per continuare.",
  "Starting {app}…": "Avvio di {app}…",
  "Docker is installed but not running. Start the Docker service to continue.":
    "Docker è installato ma non è in esecuzione. Avvia il servizio Docker per continuare.",
  "Rakazo stopped unexpectedly.": "Rakazo si è arrestato in modo imprevisto.",
  Reload: "Ricarica",
  "Mac app control": "Controllo app Mac",
  "Set up Mac app control": "Configura controllo app Mac",
  "Commands already work. To use apps, allow Accessibility and Screen Recording for Rakazo in System Settings, then restart Rakazo.":
    "I comandi funzionano già. Per usare le app, consenti Accessibilità e Registrazione schermo per Rakazo in Impostazioni di Sistema, poi riavvia Rakazo.",
  "Open System Settings": "Apri Impostazioni di Sistema",
  "Restart Rakazo": "Riavvia Rakazo",
  "Not Now": "Non ora",
  "Restart Rakazo to finish setup": "Riavvia Rakazo per completare la configurazione",
  // Page apps
  "Keep on Top": "Mantieni in primo piano",
  "Open in Rakazo": "Apri in Rakazo",
  "Uninstall…": "Disinstalla…",
  "Uninstall {name}?": "Disinstallare {name}?",
  Uninstall: "Disinstalla",
  "Allow {name} to ask its bot?": "Consentire a {name} di chiedere al proprio bot?",
  "Allow {name} to show notifications?": "Consentire a {name} di mostrare notifiche?",
  "{name} was removed.": "{name} è stato rimosso.",
  "Move to Trash": "Sposta nel Cestino",
  "Can't read this part of the screen.": "Impossibile leggere questa parte dello schermo.",
  "Click something to ask about it, or drag to select an area.":
    "Fai clic su un elemento per fare una domanda al riguardo o trascina per selezionare un’area.",
  "Drag the app into the list and turn it on.": "Trascina l’app nell’elenco e attivala.",
  "Return to Rakazo": "Torna a Rakazo",
  "Point and Ask works in other apps. Move Rakazo out of the way.":
    "«Indica e chiedi» funziona nelle altre app. Sposta di lato la finestra di Rakazo.",
  "Can't tell which window is on top here.":
    "Impossibile capire quale finestra è in primo piano qui.",
  "Password fields can't be picked.": "I campi password non possono essere selezionati.",
  "Picking isn't available on this desktop. Press Enter to ask without picking.":
    "La selezione non è disponibile su questo desktop. Premi Invio per chiedere senza selezionare.",
  "Point and Ask": "Indica e chiedi",
  "Region of {app}": "Area di {app}",
  Screen: "Schermo",
  "Screen region": "Area dello schermo",
  "This looks like a password or key, so it can't be picked.":
    "Sembra una password o una chiave, quindi non può essere selezionata.",
  "This window is private, so it can't be picked.":
    "Questa finestra è privata, quindi non può essere selezionata.",
  "To pick a region, allow Rakazo in System Settings > Privacy & Security > Screen Recording.":
    "Per selezionare un'area, consenti Rakazo in Impostazioni di Sistema > Privacy e sicurezza > Registrazione schermo.",
  "To pick, allow Rakazo in System Settings > Privacy & Security > Accessibility.":
    "Per selezionare, consenti Rakazo in Impostazioni di Sistema > Privacy e sicurezza > Accessibilità.",
  "Turn on accessibility support to pick.": "Attiva il supporto all'accessibilità per selezionare.",
  "Can’t reach Rakazo Cloud": "Impossibile raggiungere Rakazo Cloud",
  "Can’t reach {host}": "Impossibile raggiungere {host}",
  "Reconnecting…": "Riconnessione in corso…",
  "Switch server": "Cambia server",
  "Let bots on {host} use Calendar?": "Consentire ai bot su {host} di usare Calendario?",
  "They can read your events and add new ones.":
    "Possono leggere i tuoi eventi e aggiungerne di nuovi.",
  "Let bots on {host} use Reminders?": "Consentire ai bot su {host} di usare Promemoria?",
  "They can read your reminders, add new ones and mark them done.":
    "Possono leggere i tuoi promemoria, aggiungerne di nuovi e segnarli come completati.",
  "Let bots on {host} use Notes?": "Consentire ai bot su {host} di usare Note?",
  "They can read your notes and create new ones.":
    "Possono leggere le tue note e crearne di nuove.",
  "Let bots on {host} use Messages?": "Consentire ai bot su {host} di usare Messaggi?",
  "They can read your texts. You approve each text before it is sent.":
    "Possono leggere i tuoi messaggi. Approvi ogni messaggio prima che venga inviato.",
  "Let bots on {host} use Contacts?": "Consentire ai bot su {host} di usare Contatti?",
  "They can search your contacts.": "Possono cercare tra i tuoi contatti.",
  "Let bots on {host} use Mail?": "Consentire ai bot su {host} di usare Mail?",
  "They can search and read your email and save drafts.":
    "Possono cercare e leggere le tue email e salvare bozze.",
  "Let bots on {host} see this Mac’s location?":
    "Consentire ai bot su {host} di vedere la posizione di questo Mac?",
  "They can see where this Mac is.": "Possono vedere dove si trova questo Mac.",
  "You can revoke access from the app menu.": "Puoi revocare l’accesso dal menu dell’app.",
  "Send this text to {recipient}?": "Inviare questo messaggio a {recipient}?",
  "From a bot on {host}": "Da un bot su {host}",
  Send: "Invia",
  "Revoke Mac App Access": "Revoca accesso alle app del Mac",
};
