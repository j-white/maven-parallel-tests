#!/usr/bin/env bash
# Bootstrap the selected Maven from its official Central distribution using
# the hosted runner's Maven. Only subsequent steps use the selected binary.
set -euo pipefail
version=${1:?Expected Maven version}
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+-[0-9]+)?$ ]]
home="$RUNNER_TEMP/apache-maven-$version"
mvn -B -ntp -f fixtures/sample-maven/pom.xml \
  org.apache.maven.plugins:maven-dependency-plugin:3.8.1:unpack \
  "-Dartifact=org.apache.maven:apache-maven:$version:tar.gz:bin" \
  "-DoutputDirectory=$RUNNER_TEMP"
chmod +x "$home/bin/mvn"
"$home/bin/mvn" --version
echo "$home/bin" >> "$GITHUB_PATH"
