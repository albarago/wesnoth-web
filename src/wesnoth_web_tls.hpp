// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <openssl/err.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>

#include <arpa/inet.h>
#include <array>
#include <memory>
#include <stdexcept>
#include <string>

namespace wesnoth_web {

// OpenSSL negotiates with wesnothd. The WebSocket relay carries opaque bytes.
// Closed is thrown when the peer ends the session cleanly with close_notify.
template <class Error, class Closed = Error>
class tls_client {
public:
    tls_client(const std::string& hostname, const char* ca_file)
        : context_(SSL_CTX_new(TLS_client_method()), SSL_CTX_free), session_(nullptr, SSL_free)
    {
        if (!context_ || SSL_CTX_set_min_proto_version(context_.get(), TLS1_2_VERSION) != 1 ||
            SSL_CTX_load_verify_locations(context_.get(), ca_file, nullptr) != 1) {
            throw Error("Cannot initialize TLS trust store");
        }
        SSL_CTX_set_verify(context_.get(), SSL_VERIFY_PEER, nullptr);
        session_.reset(SSL_new(context_.get()));
        if (!session_) throw Error("Cannot allocate TLS session");
        SSL_set_hostflags(session_.get(), X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS);
        std::array<unsigned char, 16> address;
        const bool numeric = inet_pton(AF_INET, hostname.c_str(), address.data()) == 1 ||
                             inet_pton(AF_INET6, hostname.c_str(), address.data()) == 1;
        if (numeric) {
            if (X509_VERIFY_PARAM_set1_ip_asc(SSL_get0_param(session_.get()), hostname.c_str()) != 1) {
                throw Error("Invalid TLS server IP address");
            }
        } else if (X509_VERIFY_PARAM_set1_host(SSL_get0_param(session_.get()), hostname.c_str(), 0) != 1 ||
                   SSL_set_tlsext_host_name(session_.get(), hostname.c_str()) != 1) {
            throw Error("Cannot set TLS server identity");
        }
        std::unique_ptr<BIO, decltype(&BIO_free)> input(BIO_new(BIO_s_mem()), BIO_free);
        std::unique_ptr<BIO, decltype(&BIO_free)> output(BIO_new(BIO_s_mem()), BIO_free);
        if (!input || !output) throw Error("Cannot allocate TLS buffers");
        BIO_set_mem_eof_return(input.get(), -1);
        SSL_set_bio(session_.get(), input.release(), output.release());
        SSL_set_connect_state(session_.get());
    }

    bool handshake() {
        ERR_clear_error();
        if (!completed(SSL_connect(session_.get()))) return false;
        if (SSL_get_verify_result(session_.get()) != X509_V_OK || !SSL_get0_peer_certificate(session_.get())) {
            throw Error("TLS peer verification failed");
        }
        return true;
    }

    // Each call returns the amount consumed. On WANT_READ/WRITE, retry with the same buffer.
    std::size_t write(const void* source, std::size_t length) {
        std::size_t written = 0;
        ERR_clear_error();
        completed(SSL_write_ex(session_.get(), source, length, &written));
        return written;
    }

    std::size_t read(void* target, std::size_t length) {
        std::size_t received = 0;
        ERR_clear_error();
        completed(SSL_read_ex(session_.get(), target, length, &received));
        return received;
    }

    void feed(const void* data, std::size_t length) {
        std::size_t written = 0;
        if (BIO_write_ex(SSL_get_rbio(session_.get()), data, length, &written) != 1 || written != length) {
            throw Error("Cannot buffer incoming TLS records");
        }
    }

    template <typename Send>
    void flush(Send send) {
        std::array<unsigned char, 16384> data;
        auto* output = SSL_get_wbio(session_.get());
        while (BIO_ctrl_pending(output)) {
            std::size_t read = 0;
            if (BIO_read_ex(output, data.data(), data.size(), &read) != 1 || read == 0) {
                throw Error("Cannot drain outgoing TLS records");
            }
            send(data.data(), read);
        }
    }

private:
    bool completed(int result) {
        if (result == 1) return true;
        const int error = SSL_get_error(session_.get(), result);
        if (error == SSL_ERROR_WANT_READ || error == SSL_ERROR_WANT_WRITE) return false;
        if (SSL_get_verify_result(session_.get()) != X509_V_OK) throw Error("TLS peer verification failed");
        if (error == SSL_ERROR_ZERO_RETURN) throw Closed("TLS peer closed connection");
        throw Error("Upstream TLS protocol error");
    }

    std::unique_ptr<SSL_CTX, decltype(&SSL_CTX_free)> context_;
    std::unique_ptr<SSL, decltype(&SSL_free)> session_;
};

} // namespace wesnoth_web
