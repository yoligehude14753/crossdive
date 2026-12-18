#!/bin/bash
# Cut the 12306 phone recording after the spoken request, ending at seat availability.
# Run bash scripts/preview/train.sh with ffmpeg, ffprobe, TRAIN_SOURCE and the local WAV.
set -euo pipefail
cd "$(dirname "$0")/../.."
source_file=${TRAIN_SOURCE:-"$HOME/pam_cut/phone/Screenrecorder-2026-11-18-17-51-16-513.mp4"}
voice=${TRAIN_VOICE:-scripts/preview/voice/rail.wav}
work=$(mktemp -d "${TMPDIR:-/tmp}/crossdive-rail.XXXXXX")
trap 'rm -rf "$work"' EXIT
speech=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$voice")
lead=$(awk -v s="$speech" 'BEGIN {printf "%.3f",s+0.25}')
# Hold the unmodified date picker through the entire request. Cut before the booking tap.
ffmpeg -v error -y \
  -ss 878.92 -t 2.02 -i "$source_file" \
  -ss 885.80 -t 1.14 -i "$source_file" \
  -ss 889.14 -t 1.49 -i "$source_file" \
  -ss 1156.95 -t 2.05 -i "$source_file" \
  -ss 1239.80 -t 3.20 -i "$source_file" -i "$voice" \
  -filter_complex "
  [0:v]setpts=PTS-STARTPTS,fps=30,tpad=start_mode=clone:start_duration=${lead}[a];
  [1:v]setpts=PTS-STARTPTS,fps=30[b];
  [2:v]setpts=(PTS-STARTPTS)/1.20,fps=30[c];
  [3:v]setpts=(PTS-STARTPTS)/1.20,fps=30[d];
  [4:v]setpts=PTS-STARTPTS,fps=30,tpad=stop_mode=clone:stop_duration=0.7[e];
  [a][b][c][d][e]concat=n=5:v=1:a=0,setsar=1,format=yuv420p[out];
  [5:a]apad[voice]" \
  -map '[out]' -map '[voice]' -shortest -r 30 -c:v libx264 -preset fast -crf 17 \
  -c:a aac -b:a 96k -ar 48000 -movflags +faststart "$work/train.mp4"
ffmpeg -v error -y -sseof -0.5 -i "$work/train.mp4" -frames:v 1 "$work/train.png"
mv "$work/train.mp4" "$work/train.png" site/media/
