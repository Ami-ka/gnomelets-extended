#!/bin/bash

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
SRC_DIR="$PROJECT_ROOT/src"
ZIP_NAME="$PROJECT_ROOT/temp/gnomelets.zip"

# Create temp directory if it doesn't exist
mkdir -p "$PROJECT_ROOT/temp"

# Remove existing zip if it exists
if [ -f "$ZIP_NAME" ]; then
    rm "$ZIP_NAME"
fi

echo "📦 Compiling GResources..."
glib-compile-resources --sourcedir="$SRC_DIR" --target="$SRC_DIR/gnomelets.gresource" "$SRC_DIR/gnomelets.gresource.xml" || exit 1

echo "🌐 Compiling translations..."
if [ -d "$SRC_DIR/po" ] && command -v msgfmt >/dev/null 2>&1; then
    for po_file in "$SRC_DIR/po/"*.po; do
        [ -f "$po_file" ] || continue
        lang="$(basename "$po_file" .po)"
        mkdir -p "$SRC_DIR/locale/$lang/LC_MESSAGES"
        msgfmt -o "$SRC_DIR/locale/$lang/LC_MESSAGES/gnomelets.mo" "$po_file" || exit 1
    done
fi

echo "📦 Packaging from $SRC_DIR..."

# Zip the extension files from src
# -r: recurse into directories
cd "$SRC_DIR" || exit
zip -r "$ZIP_NAME" extension.js \
    metadata.json \
    prefs.js \
    schemas/org.gnome.shell.extensions.gnomelets.gschema.xml \
    locale \
    gnomelets.gresource \
    manager.js \
    gnomelet.js \
    indicator.js \
    utils.js \
    snow.js \
    snowInteraction.js \
    christmasProps.js \
    santaAI.js \
    climbController.js

# Add README.md from root
echo "📄 Adding README.md..."
cd "$PROJECT_ROOT" || exit
zip -g "$ZIP_NAME" README.md

echo "✅ Created $ZIP_NAME"
