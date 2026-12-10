let lastCreativeLocation = '/';

export function rememberCreativeLocation(path: string) {
  if (!path.split('?')[0].startsWith('/settings')) lastCreativeLocation = path;
}

export function getLastCreativeLocation(): string {
  return lastCreativeLocation;
}
