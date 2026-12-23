#!/usr/bin/env bash
# Runs on your computer, next to the containers; ./start starts it. The app in the container cannot
# open a dialog on your screen or reach your folders. This script does those two things for it:
#   pick   open the folder dialog of your system
#   save   copy a finished transcript to a folder that was picked before
# The app can only refer to a picked folder by its number, so it can never write anywhere else.
#   ./folder-helper.sh TRANSCRIPTS_FOLDER
set -u
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
transcripts=$(cd "$1" && pwd -P) || exit 1
box=.folders          # shared with the app: requests/ and answers/
picked=.folders-picked # not shared: which folder belongs to which number
mkdir -p "$picked"
find "$picked" -name '*-*' -mtime +60 -exec rm -f {} +

answer() { # answer ID STATUS TEXT
    printf '%s\n%s\n' "$2" "$3" > "$box/answers/$1.part" && mv -f "$box/answers/$1.part" "$box/answers/$1"
}

have() { command -v "$1" >/dev/null 2>&1; }

# Prints the chosen folder. Nothing printed means cancelled.
dialog() { # dialog START_FOLDER
    local title="Save transcripts in"
    if [ "$(uname)" = Darwin ]; then
        osascript - "$title" "$1" 2>/dev/null <<'A'
on run argv
    tell application "System Events"
        activate
        return POSIX path of (choose folder with prompt (item 1 of argv) default location (POSIX file (item 2 of argv)))
    end tell
end run
A
    elif have powershell.exe && have wslpath; then # Windows, inside WSL
        local win
        win=$(powershell.exe -NoProfile -STA -Command '
            [Console]::OutputEncoding = [Text.Encoding]::UTF8
            Add-Type -AssemblyName System.Windows.Forms
            $owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }
            $d = New-Object System.Windows.Forms.FolderBrowserDialog -Property @{ Description = "Save transcripts in" }
            if ($d.ShowDialog($owner) -eq "OK") { $d.SelectedPath }' 2>/dev/null </dev/null | tr -d '\r')
        [ -z "$win" ] || wslpath -u "$win"
    elif have kdialog && { [[ ${XDG_CURRENT_DESKTOP:-} == *KDE* ]] || ! have zenity; }; then
        kdialog --title "$title" --getexistingdirectory "$1" 2>/dev/null
    elif have zenity; then
        zenity --file-selection --directory --title="$title" --filename="$1/" 2>/dev/null
    else
        return 3
    fi
}

pick() { # pick ID
    local start dir status
    start=$(cat "$picked/last" 2>/dev/null)
    [ -d "$start" ] || start=$HOME
    dir=$(dialog "$start"); status=$?
    if [ $status -eq 3 ]; then
        answer "$1" error "No folder dialog found. Install zenity or kdialog, then try again."
    elif [ -z "$dir" ]; then
        answer "$1" cancelled ""
    elif [ ! -d "$dir" ] || [ ! -w "$dir" ]; then
        answer "$1" error "You cannot save files in $dir"
    else
        [ "$dir" = / ] || dir=${dir%/}
        printf '%s\n' "$dir" > "$picked/$1"
        printf '%s\n' "$(dirname "$dir")" > "$picked/last"
        answer "$1" ok "$dir"
    fi
}

# Never replaces a file: "name (2)" instead. A file with the same text is already saved.
save() { # save ID PICKED_NUMBER FILE_INSIDE_TRANSCRIPTS
    local dir source name target n=1
    [[ $2 =~ ^[0-9a-f-]{36}$ ]] && dir=$(cat "$picked/$2" 2>/dev/null) && [ -n "$dir" ] \
        || { answer "$1" error "This folder is not known any more. Choose it again."; return; }
    source="$transcripts/$3"
    # Only a real transcript, really inside the transcripts folder (no links to other files).
    case "$(cd "$(dirname "$source")" 2>/dev/null && pwd -P)/" in "$transcripts"/*) ;; *) source= ;; esac
    if [[ $3 != *" - transcript.txt" ]] || [ ! -f "$source" ] || [ -L "$source" ]; then
        answer "$1" error "The transcript was not found."; return
    fi
    [ -d "$dir" ] || { answer "$1" error "The folder $dir does not exist any more."; return; }
    name=$(basename "$source" " - transcript.txt")
    target="$dir/$name - transcript.txt"
    while [ -e "$target" ] || [ -L "$target" ]; do
        cmp -s "$source" "$target" && { answer "$1" ok "$dir"; return; }
        n=$((n + 1)); target="$dir/$name ($n) - transcript.txt"
    done
    if (set -C; cat "$source" > "$target") 2>/dev/null; then answer "$1" ok "$dir"
    else answer "$1" error "Could not write in $dir"; fi
}

dialog_pid=
stale=0
while :; do
    # The app looks at the age of this file to see that we are here, and we look at the app's.
    touch "$box/helper-alive"
    # Stop when the app has been gone for a while. Not at once: after sleep its file is old too.
    if [ -n "$(find "$box/app-alive" -mmin +10 2>/dev/null)" ]; then stale=$((stale + 1)); else stale=0; fi
    [ $stale -lt 600 ] || exit 0
    for file in "$box"/requests/*; do
        id=$(basename "$file")
        [[ $id =~ ^[0-9a-f-]{36}$ ]] && [ -f "$file" ] && [ ! -L "$file" ] || continue
        { IFS= read -r action; IFS= read -r folder; IFS= read -r transcript; } < "$file"
        rm -f "$file"
        case $action in
            pick)
                if [ -n "$dialog_pid" ] && kill -0 "$dialog_pid" 2>/dev/null; then
                    answer "$id" error "A folder dialog is already open. Look for it behind your browser."
                else
                    pick "$id" & dialog_pid=$!
                fi ;;
            save) save "$id" "$folder" "$transcript" ;;
        esac
    done
    sleep 0.3
done
