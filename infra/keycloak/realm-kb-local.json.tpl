{
  "id": "kb-local",
  "realm": "kb-local",
  "displayName": "Knowledge Base Local (测试身份固定可重复)",
  "enabled": true,
  "sslRequired": "external",
  "registrationAllowed": false,
  "loginWithEmailAllowed": false,
  "editUsernameAllowed": false,
  "bruteForceProtected": true,
  "bruteForceStrategy": "MULTIPLE",
  "permanentLockout": false,
  "failureFactor": 10,
  "maxTemporaryLockouts": 0,
  "quickLoginCheckMilliSeconds": 1000,
  "minimumQuickLoginWaitSeconds": 60,
  "waitIncrementSeconds": 60,
  "maxFailureWaitSeconds": 900,
  "maxDeltaTimeSeconds": 43200,
  "accessTokenLifespan": 900,
  "refreshTokenMaxReuse": 0,
  "ssoSessionIdleTimeout": 1800,
  "ssoSessionMaxLifespan": 28800,
  "offlineSessionMaxLifespan": 28800,
  "roles": {
    "realm": [
      {
        "id": "role-kb-admin",
        "name": "kb-admin",
        "description": "知识库管理权限（ACL/租户/资源管理）"
      }
    ]
  },
  "groups": [
    {
      "id": "group-finance",
      "name": "finance",
      "path": "/finance",
      "attributes": {
        "kb_tenant": [
          "tenant:a"
        ]
      }
    },
    {
      "id": "group-hr",
      "name": "hr",
      "path": "/hr",
      "attributes": {
        "kb_tenant": [
          "tenant:a"
        ]
      }
    }
  ],
  "clients": [
    {
      "id": "client-kb-api",
      "clientId": "kb-api",
      "name": "Knowledge API（资源服务端）",
      "enabled": true,
      "protocol": "openid-connect",
      "publicClient": false,
      "bearerOnly": true,
      "standardFlowEnabled": false,
      "directAccessGrantsEnabled": false,
      "serviceAccountsEnabled": false,
      "fullScopeAllowed": false
    },
    {
      "id": "client-kb-test",
      "clientId": "kb-test",
      "name": "本地测试客户端（密码模式获取用户 token）",
      "enabled": true,
      "protocol": "openid-connect",
      "publicClient": true,
      "standardFlowEnabled": false,
      "directAccessGrantsEnabled": true,
      "serviceAccountsEnabled": false,
      "redirectUris": [
        "http://localhost:*/*",
        "http://127.0.0.1:*/*"
      ],
      "webOrigins": [
        "+"
      ],
      "defaultClientScopes": [
        "web-origins",
        "acr",
        "basic",
        "roles",
        "profile",
        "email"
      ],
      "protocolMappers": [
        {
          "name": "audience-kb-api",
          "protocol": "openid-connect",
          "protocolMapper": "oidc-audience-mapper",
          "consentRequired": false,
          "config": {
            "included.client.audience": "kb-api",
            "id.token.claim": "false",
            "access.token.claim": "true"
          }
        },
        {
          "name": "groups",
          "protocol": "openid-connect",
          "protocolMapper": "oidc-group-membership-mapper",
          "consentRequired": false,
          "config": {
            "full.path": "true",
            "claim.name": "groups",
            "jsonType.label": "String",
            "multivalued": "true",
            "id.token.claim": "false",
            "access.token.claim": "true"
          }
        },
        {
          "name": "kb-tenant",
          "protocol": "openid-connect",
          "protocolMapper": "oidc-usermodel-attribute-mapper",
          "consentRequired": false,
          "config": {
            "user.attribute": "kb_tenant",
            "claim.name": "kb_tenant",
            "jsonType.label": "String",
            "multivalued": "false",
            "id.token.claim": "false",
            "access.token.claim": "true"
          }
        },
        {
          "name": "kb-roles",
          "protocol": "openid-connect",
          "protocolMapper": "oidc-usermodel-attribute-mapper",
          "consentRequired": false,
          "config": {
            "user.attribute": "kb_roles",
            "claim.name": "kb_roles",
            "jsonType.label": "String",
            "multivalued": "true",
            "id.token.claim": "false",
            "access.token.claim": "true"
          }
        },
        {
          "name": "kb-clearance",
          "protocol": "openid-connect",
          "protocolMapper": "oidc-usermodel-attribute-mapper",
          "consentRequired": false,
          "config": {
            "user.attribute": "kb_clearance",
            "claim.name": "kb_clearance",
            "jsonType.label": "String",
            "multivalued": "false",
            "id.token.claim": "false",
            "access.token.claim": "true"
          }
        }
      ]
    },
    {
      "id": "client-kb-web",
      "clientId": "kb-web",
      "name": "Knowledge Base Web（授权码 + PKCE）",
      "enabled": true,
      "protocol": "openid-connect",
      "publicClient": true,
      "standardFlowEnabled": true,
      "implicitFlowEnabled": false,
      "directAccessGrantsEnabled": false,
      "serviceAccountsEnabled": false,
      "fullScopeAllowed": false,
      "redirectUris": [
        "__WEB_PUBLIC_URL__/api/auth/callback"
      ],
      "webOrigins": [
        "__WEB_PUBLIC_URL__"
      ],
      "attributes": {
        "pkce.code.challenge.method": "S256",
        "post.logout.redirect.uris": "__WEB_PUBLIC_URL__/login"
      },
      "defaultClientScopes": [
        "web-origins",
        "acr",
        "basic",
        "roles",
        "profile",
        "email"
      ],
      "protocolMappers": [
        {
          "name": "audience-kb-api",
          "protocol": "openid-connect",
          "protocolMapper": "oidc-audience-mapper",
          "consentRequired": false,
          "config": {
            "included.client.audience": "kb-api",
            "id.token.claim": "false",
            "access.token.claim": "true"
          }
        },
        {
          "name": "groups",
          "protocol": "openid-connect",
          "protocolMapper": "oidc-group-membership-mapper",
          "consentRequired": false,
          "config": {
            "full.path": "true",
            "claim.name": "groups",
            "jsonType.label": "String",
            "multivalued": "true",
            "id.token.claim": "false",
            "access.token.claim": "true"
          }
        },
        {
          "name": "kb-tenant",
          "protocol": "openid-connect",
          "protocolMapper": "oidc-usermodel-attribute-mapper",
          "consentRequired": false,
          "config": {
            "user.attribute": "kb_tenant",
            "claim.name": "kb_tenant",
            "jsonType.label": "String",
            "multivalued": "false",
            "id.token.claim": "false",
            "access.token.claim": "true"
          }
        },
        {
          "name": "kb-roles",
          "protocol": "openid-connect",
          "protocolMapper": "oidc-usermodel-attribute-mapper",
          "consentRequired": false,
          "config": {
            "user.attribute": "kb_roles",
            "claim.name": "kb_roles",
            "jsonType.label": "String",
            "multivalued": "true",
            "id.token.claim": "false",
            "access.token.claim": "true"
          }
        },
        {
          "name": "kb-clearance",
          "protocol": "openid-connect",
          "protocolMapper": "oidc-usermodel-attribute-mapper",
          "consentRequired": false,
          "config": {
            "user.attribute": "kb_clearance",
            "claim.name": "kb_clearance",
            "jsonType.label": "String",
            "multivalued": "false",
            "id.token.claim": "false",
            "access.token.claim": "true"
          }
        }
      ]
    },
    {
      "id": "client-kb-identity-mgmt",
      "clientId": "kb-identity-mgmt",
      "name": "Knowledge API 身份管理（服务账号，用户/组管理）",
      "enabled": true,
      "protocol": "openid-connect",
      "publicClient": false,
      "secret": "__KB_IDENTITY_CLIENT_SECRET__",
      "standardFlowEnabled": false,
      "directAccessGrantsEnabled": false,
      "serviceAccountsEnabled": true,
      "fullScopeAllowed": true,
      "attributes": {},
      "defaultClientScopes": [
        "basic",
        "roles",
        "kc-admin-api"
      ],
      "optionalClientScopes": []
    }
  ],
  "users": [
    {
      "id": "user-admin",
      "username": "admin",
      "enabled": true,
      "firstName": "Adam",
      "lastName": "Admin",
      "email": "admin@kb.local",
      "emailVerified": true,
      "attributes": {
        "kb_tenant": [
          "tenant:a"
        ],
        "kb_roles": [
          "kb-admin",
          "kb-platform"
        ],
        "kb_clearance": [
          "internal"
        ]
      },
      "credentials": [
        {
          "type": "password",
          "value": "admin-local-dev",
          "temporary": false
        }
      ],
      "realmRoles": [
        "kb-admin"
      ],
      "groups": []
    },
    {
      "id": "user-admin-b",
      "username": "admin-b",
      "enabled": true,
      "firstName": "Bea",
      "lastName": "AdminB",
      "email": "admin-b@kb.local",
      "emailVerified": true,
      "attributes": {
        "kb_tenant": [
          "tenant:b"
        ],
        "kb_roles": [
          "kb-admin"
        ],
        "kb_clearance": [
          "internal"
        ]
      },
      "credentials": [
        {
          "type": "password",
          "value": "adminb-local-dev",
          "temporary": false
        }
      ],
      "realmRoles": [
        "kb-admin"
      ],
      "groups": []
    },
    {
      "id": "user-alice",
      "username": "alice",
      "enabled": true,
      "firstName": "Alice",
      "lastName": "Finance",
      "email": "alice@kb.local",
      "emailVerified": true,
      "attributes": {
        "kb_tenant": [
          "tenant:a"
        ],
        "kb_clearance": [
          "internal"
        ]
      },
      "credentials": [
        {
          "type": "password",
          "value": "alice-local-dev",
          "temporary": false
        }
      ],
      "groups": [
        "/finance"
      ]
    },
    {
      "id": "user-bob",
      "username": "bob",
      "enabled": true,
      "firstName": "Bob",
      "lastName": "Hr",
      "email": "bob@kb.local",
      "emailVerified": true,
      "attributes": {
        "kb_tenant": [
          "tenant:a"
        ],
        "kb_clearance": [
          "internal"
        ]
      },
      "credentials": [
        {
          "type": "password",
          "value": "bob-local-dev",
          "temporary": false
        }
      ],
      "groups": [
        "/hr"
      ]
    },
    {
      "id": "user-carol",
      "username": "carol",
      "enabled": true,
      "firstName": "Carol",
      "lastName": "Both",
      "email": "carol@kb.local",
      "emailVerified": true,
      "attributes": {
        "kb_tenant": [
          "tenant:a"
        ],
        "kb_clearance": [
          "internal"
        ]
      },
      "credentials": [
        {
          "type": "password",
          "value": "carol-local-dev",
          "temporary": false
        }
      ],
      "groups": [
        "/finance",
        "/hr"
      ]
    },
    {
      "id": "user-erin",
      "username": "erin",
      "enabled": true,
      "firstName": "Erin",
      "lastName": "TenantB",
      "email": "erin@tenantb.local",
      "emailVerified": true,
      "attributes": {
        "kb_tenant": [
          "tenant:b"
        ],
        "kb_clearance": [
          "internal"
        ]
      },
      "credentials": [
        {
          "type": "password",
          "value": "erin-local-dev",
          "temporary": false
        }
      ],
      "groups": [
        "/finance"
      ]
    },
    {
      "id": "svc-kb-identity-mgmt",
      "username": "service-account-kb-identity-mgmt",
      "enabled": true,
      "emailVerified": false,
      "serviceAccountClientId": "kb-identity-mgmt",
      "attributes": {},
      "notBefore": 0,
      "clientRoles": {
        "realm-management": [
          "manage-users",
          "view-users",
          "query-users",
          "query-groups"
        ]
      },
      "groups": []
    }
  ],
  "components": {
    "org.keycloak.userprofile.UserProfileProvider": [
      {
        "name": "declarative-user-profile",
        "providerId": "declarative-user-profile",
        "subType": "",
        "config": {
          "kc.user.profile.config": [
            "{\"attributes\": [{\"name\": \"username\", \"displayName\": \"${username}\", \"validations\": {\"length\": {\"min\": 3, \"max\": 255}, \"username-prohibited-characters\": {}, \"up-username-not-idn-homograph\": {}}, \"permissions\": {\"view\": [\"admin\", \"user\"], \"edit\": [\"admin\", \"user\"]}, \"multivalued\": false}, {\"name\": \"email\", \"displayName\": \"${email}\", \"validations\": {\"email\": {}, \"length\": {\"max\": 255}}, \"required\": {\"roles\": [\"user\"]}, \"permissions\": {\"view\": [\"admin\", \"user\"], \"edit\": [\"admin\", \"user\"]}, \"multivalued\": false}, {\"name\": \"firstName\", \"displayName\": \"${firstName}\", \"validations\": {\"length\": {\"max\": 255}, \"person-name-prohibited-characters\": {}}, \"required\": {\"roles\": [\"user\"]}, \"permissions\": {\"view\": [\"admin\", \"user\"], \"edit\": [\"admin\", \"user\"]}, \"multivalued\": false}, {\"name\": \"lastName\", \"displayName\": \"${lastName}\", \"validations\": {\"length\": {\"max\": 255}, \"person-name-prohibited-characters\": {}}, \"required\": {\"roles\": [\"user\"]}, \"permissions\": {\"view\": [\"admin\", \"user\"], \"edit\": [\"admin\", \"user\"]}, \"multivalued\": false}, {\"name\": \"kb_tenant\", \"displayName\": \"KB 租户\", \"group\": \"kb\", \"validations\": {\"pattern\": {\"pattern\": \"^[a-z0-9][a-z0-9:_-]*$\"}, \"length\": {\"max\": 64}}, \"permissions\": {\"view\": [\"admin\"], \"edit\": [\"admin\"]}, \"multivalued\": false}, {\"name\": \"kb_roles\", \"displayName\": \"KB 角色\", \"group\": \"kb\", \"permissions\": {\"view\": [\"admin\"], \"edit\": [\"admin\"]}, \"multivalued\": true}, {\"name\": \"kb_clearance\", \"displayName\": \"KB 密级\", \"group\": \"kb\", \"permissions\": {\"view\": [\"admin\"], \"edit\": [\"admin\"]}, \"multivalued\": false}], \"groups\": [{\"name\": \"user-metadata\", \"displayHeader\": \"User metadata\", \"displayDescription\": \"Attributes, which refer to user metadata\"}, {\"name\": \"kb\", \"displayHeader\": \"Knowledge Base\", \"displayDescription\": \"知识库授权用的属性（租户 / 角色 / 密级），仅管理侧可改\"}]}"
          ]
        }
      }
    ]
  }
}
