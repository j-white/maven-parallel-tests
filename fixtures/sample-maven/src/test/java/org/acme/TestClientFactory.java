package org.acme;

import java.net.http.HttpClient;

final class TestClientFactory {
    static HttpClient create() {
        return HttpClient.newHttpClient();
    }
}
