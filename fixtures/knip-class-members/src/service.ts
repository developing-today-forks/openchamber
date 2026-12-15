export class Service {
  usedMethod(): string {
    return 'used';
  }

  usedThroughRef(): string {
    return 'referenced through a typed React ref';
  }

  unusedMethod(): string {
    return 'dead';
  }
}
