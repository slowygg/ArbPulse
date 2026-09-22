/** A source adapter must emit neutral quotes; no provider details leak into the engine. */
export class BookmakerConnector {
  constructor(name) {
    this.name = name;
  }

  async getEvents() { throw new Error('getEvents() is not implemented'); }
  async getQuotes() { throw new Error('getQuotes() is not implemented'); }
  async getLimit() { throw new Error('getLimit() is not implemented'); }
}
